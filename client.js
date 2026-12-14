/**
 * dsh-rollback-tool — browser half.
 *
 * A panel on this bundle's own detail page: current version, saved snapshots, and
 * the rollback steps. Everything it shows comes from the Host route
 * `/plugins/dsh-rollback-tool/api?action=...`; the page never touches the disk and
 * never decides on its own that a swap is safe.
 */
window.__ModuleLoader__.load({
  id: 'dsh-rollback-tool',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useCallback } = React;

    const API = '/plugins/dsh-rollback-tool/api';
    const HTTP_TIMEOUT_MS = 30000;

    /** Fetch with our own deadline: the browser default is minutes, which reads as a hung panel. */
    async function call(action, { method = 'GET', body, timeoutMs = HTTP_TIMEOUT_MS } = {}) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(`${API}?action=${encodeURIComponent(action)}`, {
          method,
          signal: controller.signal,
          headers: body ? { 'content-type': 'application/json' } : undefined,
          body: body ? JSON.stringify(body) : undefined,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
        return data;
      } finally {
        clearTimeout(timer);
      }
    }

    function human(n) {
      const v = Number(n) || 0;
      if (v < 1024) return `${v} B`;
      const units = ['KB', 'MB', 'GB', 'TB'];
      let x = v;
      let i = -1;
      do {
        x /= 1024;
        i++;
      } while (x >= 1024 && i < units.length - 1);
      return `${x.toFixed(1)} ${units[i]}`;
    }

    function when(iso) {
      if (!iso) return '';
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return '';
      const p = (n) => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    }

    const S = {
      wrap: { display: 'flex', flexDirection: 'column', gap: 12, padding: '4px 0 8px' },
      card: {
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 10,
        background: 'var(--dsw-alias-bg-layer-1)',
        padding: '12px 14px',
      },
      headRow: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
      title: { fontSize: 13, fontWeight: 600, color: 'var(--dsw-alias-label-primary)', margin: 0 },
      desc: { fontSize: 12, lineHeight: 1.6, color: 'var(--dsw-alias-label-secondary)', margin: '6px 0 0' },
      badge: (ok) => ({
        fontSize: 11,
        padding: '1px 7px',
        borderRadius: 999,
        border: '1px solid var(--dsw-alias-border-l2)',
        color: ok ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-state-warn-primary)',
        whiteSpace: 'nowrap',
      }),
      btn: {
        fontSize: 12,
        padding: '5px 11px',
        borderRadius: 7,
        cursor: 'pointer',
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-label-primary)',
      },
      btnPrimary: {
        fontSize: 12,
        padding: '5px 11px',
        borderRadius: 7,
        cursor: 'pointer',
        border: '1px solid var(--dsw-alias-brand-primary)',
        background: 'var(--dsw-alias-brand-primary)',
        color: 'var(--dsw-alias-bg-base)',
        fontWeight: 600,
      },
      row: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 10,
        padding: '7px 0',
        borderTop: '1px solid var(--dsw-alias-border-l1)',
        fontSize: 12,
        color: 'var(--dsw-alias-label-primary)',
      },
      mono: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 11 },
      // Its own scroll box: the versions list is the only section that grows
      // without bound, and letting it size the panel would hide the snapshots.
      versionScroll: {
        maxHeight: 320,
        overflowY: 'auto',
        marginTop: 8,
        paddingRight: 4,
        overscrollBehavior: 'contain',
      },
      muted: { color: 'var(--dsw-alias-label-secondary)', fontSize: 11 },
      err: { color: 'var(--dsw-alias-state-error-primary)', fontSize: 12, lineHeight: 1.6 },
      ok: { color: 'var(--dsw-alias-state-success-primary)', fontSize: 12, lineHeight: 1.6 },
      note: {
        fontSize: 11,
        lineHeight: 1.7,
        color: 'var(--dsw-alias-label-secondary)',
        background: 'var(--dsw-alias-bg-layer-2)',
        borderRadius: 7,
        padding: '8px 10px',
      },
    };

    function RollbackPanel(props) {
      const t = props.t || ((k) => k);
      const [state, setState] = useState(null);
      const [busy, setBusy] = useState('');
      const [error, setError] = useState('');
      const [message, setMessage] = useState('');
      const [versions, setVersions] = useState(null);
      // Open when the list first arrives (the user just asked for it) but
      // foldable afterwards: at 30+ versions it pushes everything below it off
      // the panel, and the rows are tall enough to scroll.
      const [versionsOpen, setVersionsOpen] = useState(true);

      const refresh = useCallback(async () => {
        setError('');
        try {
          const data = await call('status');
          setState(data);
        } catch (e) {
          setError(String(e.message || e));
        }
      }, []);

      useEffect(() => {
        refresh();
      }, [refresh]);

      const run = async (label, fn) => {
        setBusy(label);
        setError('');
        setMessage('');
        try {
          const result = await fn();
          if (result && result.message) setMessage(result.message);
          await refresh();
          return result;
        } catch (e) {
          setError(String(e.message || e));
          return null;
        } finally {
          setBusy('');
        }
      };

      const install = state?.install;
      const running = state?.running;
      const snapshots = state?.snapshots || [];
      const downloads = state?.downloads || [];
      const job = state?.download;
      const downloading = !!(job && job.stage !== 'done' && job.stage !== 'failed');
      const plan = state?.plan;

      // A download runs for minutes on the Host; the panel only sees it through
      // `status`, so it polls while a job is live and stops the moment it ends.
      useEffect(() => {
        if (!downloading) return undefined;
        const timer = setInterval(() => {
          call('status')
            .then(setState)
            .catch(() => {});
        }, 1200);
        return () => clearInterval(timer);
      }, [downloading]);

      return h(
        'div',
        { style: S.wrap },

        // ---- current install -------------------------------------------------
        h(
          'div',
          { style: S.card },
          h(
            'div',
            { style: S.headRow },
            h('p', { style: S.title }, t('currentTitle')),
            install?.valid
              ? h('span', { style: S.badge(!running) }, running ? t('running') : t('idle'))
              : h('span', { style: S.badge(false) }, t('invalid'))
          ),
          h(
            'div',
            { style: { ...S.desc, ...S.mono } },
            install?.valid
              ? `${install.version}  ·  ${install.path}`
              : install?.path
                ? `${install.path}${t('notAnInstall')}`
                : t('noInstallDir')
          ),
          install?.valid
            ? h(
                'div',
                { style: { ...S.desc, marginTop: 8 } },
                h('span', { style: S.muted }, `${t('snapshotsStored')}: ${snapshots.length}`),
                state?.paths?.library ? h('span', { style: S.muted }, `  ·  ${state.paths.library}`) : null
              )
            : null,
          h(
            'div',
            { style: { ...S.headRow, marginTop: 10 } },
            h(
              'button',
              { type: 'button', style: S.btn, onClick: () => refresh(), disabled: !!busy },
              t('refresh')
            ),
            install?.valid
              ? h(
                  'button',
                  {
                    type: 'button',
                    style: S.btn,
                    disabled: !!busy,
                    onClick: () =>
                      run('snapshot', async () => {
                        const r = await call('snapshot', { method: 'POST', body: {} });
                        return { message: `${t('snapshotDone')}: ${r.version} · ${r.files} files / ${human(r.bytes)}` };
                      }),
                  },
                  busy === 'snapshot' ? t('working') : t('snapshotNow')
                )
              : null,
            h(
              'button',
              {
                type: 'button',
                style: S.btn,
                disabled: !!busy,
                onClick: () =>
                  run('versions', async () => {
                    const r = await call('versions', { timeoutMs: 45000 });
                    setVersions(r.versions || []);
                    if (r.errors?.length) return { message: `${t('partialSources')}: ${r.errors.join('; ')}` };
                    return { message: `${r.versions?.length || 0} ${t('versionsFound')}` };
                  }),
              },
              busy === 'versions' ? t('working') : t('checkVersions')
            )
          )
        ),

        error ? h('div', { style: S.err }, error) : null,
        message ? h('div', { style: S.ok }, message) : null,
        busy ? h('div', { style: S.muted }, `${t('working')} ${busy}…`) : null,

        // ---- official versions ----------------------------------------------
        // The feed can return dozens of versions, so the list scrolls inside its
        // own box and folds away: an unbounded list would push the snapshots and
        // the plan below it off the screen entirely.
        versions && versions.length
          ? h(
              'div',
              { style: S.card },
              h(
                'div',
                { style: S.headRow },
                h('p', { style: S.title }, t('versionsTitle')),
                h('span', { style: S.muted }, String(versions.length)),
                h(
                  'button',
                  {
                    type: 'button',
                    style: {
                      ...S.btn,
                      marginLeft: 'auto',
                      padding: '3px 10px',
                      color: 'var(--dsw-alias-label-secondary)',
                    },
                    'aria-expanded': versionsOpen ? 'true' : 'false',
                    onClick: () => setVersionsOpen((open) => !open),
                  },
                  versionsOpen ? t('collapse') : t('expand')
                )
              ),
              versionsOpen
                ? h(
                    'div',
                    { style: S.versionScroll },
                    h('p', { style: { ...S.desc, marginBottom: 6 } }, t('downloadHint')),
                    versions.map((v, i) => {
                      const dl = (downloads || []).find((d) => d.version === v.version);
                      const job = state?.download?.version === v.version ? state.download : null;
                      const running = job && job.stage !== 'done' && job.stage !== 'failed';
                      const tag = running
                        ? `${t('downloading')} ${job.stage}${
                            job.total
                              ? ` ${Math.round((Number(job.done) / Number(job.total)) * 100)}%`
                              : ''
                          }`
                        : job?.stage === 'failed'
                          ? `${t('downloadFailed')}: ${job.error}`
                          : dl
                            ? `${human(dl.bytes)}  ·  ${dl.files} ${t('files')}${
                                dl.complete ? '' : `  ${t('incomplete')}`
                              }`
                            : v.feedSize
                              ? human(v.feedSize)
                              : when(v.publishedAt);
                      return h(
                        'div',
                        {
                          key: v.version,
                          style: { ...S.row, borderTop: i === 0 ? 'none' : S.row.borderTop },
                        },
                        h(
                          'div',
                          { style: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 } },
                          h('span', { style: S.mono }, v.version),
                          h(
                            'span',
                            { style: running ? S.muted : job?.stage === 'failed' ? S.err : S.muted },
                            tag
                          )
                        ),
                        h(
                          'div',
                          { style: { display: 'flex', gap: 6, flexShrink: 0 } },
                          running
                            ? h('button', { type: 'button', style: S.btn, disabled: true }, t('downloading'))
                            : dl && dl.complete
                              ? h(
                                  'button',
                                  {
                                    type: 'button',
                                    style: S.btnPrimary,
                                    disabled: !!busy || !install?.valid,
                                    onClick: () =>
                                      run('install', async () => {
                                        const r = await call('install-download', {
                                          method: 'POST',
                                          body: { version: v.version },
                                          timeoutMs: 300000,
                                        });
                                        return {
                                          message: r.scheduled
                                            ? `${t('stagedReady')}: ${r.fromVersion} \u2192 ${r.toVersion}`
                                            : `${t('installed')}: ${r.toVersion}`,
                                        };
                                      }),
                                  },
                                  busy === 'install' ? t('working') : t('install')
                                )
                              : h(
                                  'button',
                                  {
                                    type: 'button',
                                    style: S.btn,
                                    disabled: !!busy,
                                    onClick: () =>
                                      run(`download:${v.version}`, async () => {
                                        await call('download', {
                                          method: 'POST',
                                          body: { version: v.version },
                                        });
                                        setMessage(`${t('downloadStarted')}: ${v.version}`);
                                        return null;
                                      }),
                                  },
                                  dl ? t('redownload') : t('download')
                                ),
                          dl
                            ? h(
                                'button',
                                {
                                  type: 'button',
                                  style: { ...S.btn, color: 'var(--dsw-alias-state-error-primary)' },
                                  disabled: !!busy || running,
                                  onClick: () =>
                                    run(`delete-download:${v.version}`, async () => {
                                      await call('delete-download', {
                                        method: 'POST',
                                        body: { version: v.version },
                                      });
                                      return { message: `${t('deleted')}: ${v.version}` };
                                    }),
                                },
                                t('delete')
                              )
                            : null
                        )
                      );
                    })
                  )
                : null
            )
          : null,

        // ---- snapshots ------------------------------------------------------
        h(
          'div',
          { style: S.card },
          h('p', { style: S.title }, t('snapshotsTitle')),
          snapshots.length === 0
            ? h('p', { style: S.desc }, t('noSnapshots'))
            : snapshots.map((snap, i) =>
                h(
                  'div',
                  { key: snap.id, style: { ...S.row, borderTop: i === 0 ? 'none' : S.row.borderTop } },
                  h(
                    'div',
                    { style: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 } },
                    h(
                      'span',
                      { style: S.mono },
                      `${snap.version}  ·  ${human(snap.bytes)}  ·  ${snap.files} ${t('files')}`
                    ),
                    h('span', { style: S.muted }, `${when(snap.createdAt)}  ${snap.note || ''}${snap.usable ? '' : `  ${t('unusable')}`}`)
                  ),
                  h(
                    'div',
                    { style: { display: 'flex', gap: 6, flexShrink: 0 } },
                    h(
                      'button',
                      {
                        type: 'button',
                        style: S.btnPrimary,
                        disabled: !!busy || !install?.valid || !snap.usable,
                        onClick: () =>
                          run('prepare', async () => {
                            const r = await call('prepare', { method: 'POST', body: { target: snap.id } });
                            return {
                              message: `${t('prepared')}: ${r.fromVersion} → ${r.toVersion} (${r.files} ${t('files')})`,
                            };
                          }),
                      },
                      t('prepare')
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        style: { ...S.btn, color: 'var(--dsw-alias-state-error-primary)' },
                        disabled: !!busy,
                        onClick: () =>
                          run('delete', async () => {
                            await call('delete-snapshot', { method: 'POST', body: { target: snap.id } });
                            return { message: t('deleted') };
                          }),
                      },
                      t('delete')
                    )
                  )
                )
              )
        ),

        // ---- pending plan ---------------------------------------------------
        plan
          ? h(
              'div',
              { style: S.card },
              h(
                'div',
                { style: S.headRow },
                h('p', { style: S.title }, t('planTitle')),
                h('span', { style: S.badge(false) }, t('planReady'))
              ),
              h(
                'p',
                { style: { ...S.desc, ...S.mono } },
                `${plan.fromVersion}  →  ${plan.toVersion}`
              ),
              h('p', { style: S.desc }, plan.staging),
              h(
                'div',
                { style: { ...S.headRow, marginTop: 10 } },
                h(
                  'button',
                  {
                    type: 'button',
                    style: S.btnPrimary,
                    disabled: !!busy,
                    onClick: () =>
                      run('schedule', async () => {
                        const r = await call('schedule', { method: 'POST' });
                        return { message: `${t('scheduled')} (PID ${r.pid})` };
                      }),
                  },
                  busy === 'schedule' ? t('working') : t('scheduleAfterExit')
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    style: S.btn,
                    disabled: !!busy,
                    onClick: () =>
                      run('cancel', async () => {
                        await call('cancel', { method: 'POST' });
                        return { message: t('cancelled') };
                      }),
                  },
                  t('cancelPlan')
                )
              ),
              running ? h('p', { style: { ...S.note, marginTop: 10 } }, t('runningNote')) : null
            )
          : null,

        // ---- footer note ----------------------------------------------------
        h(
          'p',
          { style: S.note },
          t('safetyNote'),
          state?.paths?.data ? h('span', { style: { ...S.mono, display: 'block', marginTop: 4 } }, state.paths.data) : null
        )
      );
    }

    const NS = 'dsh-rollback-tool';
    const PANEL_KEY = 'dsh-rollback-tool';

    /**
     * The user's answers about where this plugin appears. The browser half has no
     * settings store of its own, so the truth lives on the Host (`status` returns
     * it, `prefs` writes it) and this module keeps the last copy plus listeners so
     * a switch flipped on the settings page re-applies the sidebar gate at once.
     */
    const prefsStore = {
      value: { sidebar: false },
      listeners: new Set(),
      get() {
        return this.value;
      },
      set(patch) {
        const next = patch || {};
        // Merge, but only take `sidebar` when the caller actually said so. Treating
        // an absent key as `false` would let any partial update quietly switch the
        // sidebar entry off.
        this.value = 'sidebar' in next
          ? { ...this.value, ...next, sidebar: next.sidebar === true }
          : { ...this.value, ...next };
        for (const listener of Array.from(this.listeners)) {
          try {
            listener(this.value);
          } catch {
            /* a broken listener must not stop the others */
          }
        }
        return this.value;
      },
      subscribe(listener) {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
      },
    };

    /**
     * A registration that can be taken back and put up again. The sidebar's two
     * seats (the panel body and its rail row) exist only while the user says so,
     * and `dispose` is required rather than optional because the same gate is
     * re-opened every time the switch flips.
     */
    function createGate(register, initiallyVisible = false) {
      let ready = false;
      let wanted = initiallyVisible === true;
      let dispose = null;
      let retired = false;
      const apply = () => {
        if (!ready || retired) return;
        if (wanted && dispose === null) {
          const off = register();
          dispose = typeof off === 'function' ? off : () => {};
          return;
        }
        if (!wanted && dispose !== null) {
          const stop = dispose;
          dispose = null;
          stop();
        }
      };
      return {
        available() {
          ready = true;
          apply();
        },
        setVisible(visible) {
          wanted = visible === true;
          apply();
        },
        visible() {
          return dispose !== null;
        },
        retire() {
          // `apply` refuses to touch anything once retired, so the teardown has to
          // happen here: leaving the registrations behind would keep a rail row
          // pointing at a component whose module is already unloaded.
          retired = true;
          if (dispose !== null) {
            const stop = dispose;
            dispose = null;
            stop();
          }
        },
      };
    }

    /* ---------------------------------------------------------------- icons -- */

    /**
     * Rail glyph. A client bundle cannot import anything that lives inside the
     * host, so the mark is drawn here: a circular arrow, the universal "go back".
     */
    function RollbackGlyph(props) {
      const size = Number(props?.size) || 16;
      const active = props?.active === true;
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 16 16',
          fill: 'none',
          'aria-hidden': 'true',
          style: { flexShrink: 0 },
        },
        h('path', {
          d: 'M3.2 8a4.8 4.8 0 1 0 1.7-3.7',
          stroke: active ? 'var(--dsw-alias-brand-primary)' : 'currentColor',
          strokeWidth: 1.6,
          strokeLinecap: 'round',
        }),
        h('path', {
          d: 'M2.6 2.2v3.1h3.1',
          stroke: active ? 'var(--dsw-alias-brand-primary)' : 'currentColor',
          strokeWidth: 1.6,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        })
      );
    }

    /* ----------------------------------------------------- settings section -- */

    /** One preference row: a label, an explanation, and a switch. */
    function PrefRow(props) {
      const { title, desc, on, disabled, onToggle, t } = props;
      return h(
        'div',
        { style: { ...S.row, alignItems: 'flex-start' } },
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 } },
          h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-label-primary)' } }, title),
          desc ? h('span', { style: { ...S.muted, lineHeight: 1.6 } }, desc) : null
        ),
        h(
          'button',
          {
            type: 'button',
            role: 'switch',
            'aria-checked': on ? 'true' : 'false',
            'aria-label': title,
            disabled: !!disabled,
            onClick: onToggle,
            style: {
              flexShrink: 0,
              width: 38,
              height: 22,
              padding: 2,
              borderRadius: 999,
              cursor: disabled ? 'default' : 'pointer',
              border: '1px solid var(--dsw-alias-border-l2)',
              background: on ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-bg-layer-2)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: on ? 'flex-end' : 'flex-start',
              opacity: disabled ? 0.6 : 1,
            },
          },
          h('span', {
            style: {
              width: 16,
              height: 16,
              borderRadius: '50%',
              background: on ? 'var(--dsw-alias-bg-base)' : 'var(--dsw-alias-label-secondary)',
            },
          })
        )
      );
    }

    /**
     * Settings → Version rollback. The same data as the detail-page panel, plus the
     * one choice that belongs to settings: whether the sidebar keeps a door open.
     */
    function SettingsPanel(props) {
      const t = props.t || ((k) => k);
      const [state, setState] = useState(null);
      const [busy, setBusy] = useState('');
      const [error, setError] = useState('');

      const refresh = useCallback(async () => {
        setError('');
        try {
          const data = await call('status');
          setState(data);
          prefsStore.set(data.prefs || {});
        } catch (e) {
          setError(String(e.message || e));
        }
      }, []);

      useEffect(() => {
        refresh();
      }, [refresh]);

      const toggleSidebar = async () => {
        const next = { sidebar: prefsStore.get().sidebar !== true };
        setBusy('prefs');
        setError('');
        try {
          const r = await call('prefs', { method: 'POST', body: { prefs: next } });
          prefsStore.set(r.prefs || next);
        } catch (e) {
          setError(String(e.message || e));
        } finally {
          setBusy('');
        }
      };

      const install = state?.install;
      const running = state?.running;
      const sidebarOn = prefsStore.get().sidebar === true;

      return h(
        'div',
        { style: S.wrap },

        h(
          'div',
          { style: S.card },
          h(
            'div',
            { style: S.headRow },
            h('p', { style: S.title }, t('currentTitle')),
            install?.valid
              ? h('span', { style: S.badge(!running) }, running ? t('running') : t('idle'))
              : h('span', { style: S.badge(false) }, t('invalid'))
          ),
          h(
            'div',
            { style: { ...S.desc, ...S.mono } },
            install?.valid
              ? `${install.version}  ·  ${install.path}`
              : install?.path
                ? `${install.path}${t('notAnInstall')}`
                : t('noInstallDir')
          ),
          h(
            'div',
            { style: { ...S.headRow, marginTop: 10 } },
            h(
              'button',
              { type: 'button', style: S.btn, onClick: () => refresh(), disabled: !!busy },
              t('refresh')
            ),
            h(
              'span',
              { style: S.muted },
              `${t('snapshotsStored')}: ${(state?.snapshots || []).length}`
            )
          ),
          error ? h('div', { style: { ...S.err, marginTop: 8 } }, error) : null
        ),

        h(
          'div',
          { style: S.card },
          h('p', { style: S.title }, t('displayTitle')),
          h('p', { style: S.desc }, t('displayDesc')),
          h(PrefRow, {
            title: t('sidebarSwitch'),
            desc: t('sidebarSwitchDesc'),
            on: sidebarOn,
            disabled: busy === 'prefs',
            onToggle: toggleSidebar,
            t,
          }),
          h(
            'p',
            { style: { ...S.note, marginTop: 10 } },
            t('detailPageHint'),
            h('span', { style: { ...S.mono, display: 'block', marginTop: 4 } }, t('openDetailHint'))
          )
        ),

        h(
          'p',
          { style: S.note },
          t('safetyNote'),
          state?.paths?.data ? h('span', { style: { ...S.mono, display: 'block', marginTop: 4 } }, state.paths.data) : null
        )
      );
    }

    const inject = ['slots', 'locale'];

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh: ZH, en: EN }), `${NS}: copy`);
      const t = ctx.locale.bind(NS);
      const readLayout = () => (typeof ctx.get === 'function' ? ctx.get('layout') : undefined);

      ctx.slots.inject('plugins.detail.section', () =>
        ctx.slots.register(
          {
            name: 'plugins.detail.section',
            id: `${NS}.panel`,
            order: 40,
            label: () => t('sectionTitle'),
            locale: NS,
          },
          (props) => {
            // Only this bundle's own page carries the panel. The slot is mounted for
            // every plugin detail page and the package name lives on `subject.pkg.name`,
            // so an unreadable subject must return null rather than fall through.
            const subject = props?.subject;
            if (subject?.kind === 'item') return null;
            if (subject?.pkg?.name !== NS) return null;
            return h(RollbackPanel, { ...props, t });
          }
        )
      );

      // Settings → one page of its own, and the rail glyph that addresses it. The
      // two slots are linked by the shared id: the shell falls back to its default
      // gear unless `settings.section.icon` carries the same id.
      ctx.slots.inject('settings.section', () =>
        ctx.slots.register(
          {
            name: 'settings.section',
            id: NS,
            order: 63,
            label: () => t('sectionTitle'),
            locale: NS,
          },
          (props) => h(SettingsPanel, { ...props, t })
        )
      );

      ctx.slots.inject('settings.section.icon', () =>
        ctx.slots.register(
          {
            name: 'settings.section.icon',
            id: NS,
            order: 63,
            label: () => t('sectionTitle'),
          },
          (props) => h(RollbackGlyph, props)
        )
      );

      // The sidebar's two seats travel together: the panel body (`main`, keyed by
      // the same id the rail row uses) and the rail row itself.
      const sidebarGate = createGate(() => {
        const offPanel = ctx.slots.register(
          { name: 'main', key: PANEL_KEY, locale: NS },
          (props) => h(RollbackPanel, { ...props, t })
        );
        const offRow = ctx.slots.register(
          { name: 'sidebar.panellist', id: PANEL_KEY, order: 5, label: () => t('sectionTitle'), locale: NS },
          (owner) => h(RollbackGlyph, { size: owner?.size ?? 16, active: owner?.active === true })
        );
        return () => {
          // Drop the selection before the panel goes away, or the main column
          // would point at a key nobody answers any more.
          const layout = readLayout();
          try {
            if (layout?.panelInfo?.getSnapshot?.().activePanelId === PANEL_KEY) layout.selectPanel(null);
          } catch {
            /* selection is best-effort; the registration still has to go */
          }
          if (typeof offRow === 'function') offRow();
          if (typeof offPanel === 'function') offPanel();
        };
      }, prefsStore.get().sidebar === true);

      // The rail only exists on hosts that declare `sidebar.panellist`, so the gate
      // learns availability from the inject itself rather than guessing.
      ctx.slots.inject('sidebar.panellist', () => {
        sidebarGate.available();
      });

      // Load the saved answer once, then follow every flip of the switch.
      call('status')
        .then((data) => prefsStore.set(data?.prefs || {}))
        .catch(() => {
          /* an unreachable Host leaves the default (no sidebar seat) in place */
        });

      const unsubscribe = prefsStore.subscribe((prefs) => {
        sidebarGate.setVisible(prefs.sidebar === true);
      });

      ctx.effect(
        () => () => {
          unsubscribe();
          sidebarGate.retire();
        },
        `${NS}: sidebar gate`
      );
    }

    const ZH = {
      sectionTitle: '版本回退',
      currentTitle: '当前安装',
      running: 'DSH 正在运行',
      idle: '可安全替换',
      invalid: '路径无效',
      notAnInstall: '（不是有效的 DSH 安装目录）',
      noInstallDir: '还没有设置安装目录',
      displayTitle: '显示位置',
      displayDesc: '选择这个插件在哪里出现。改动会立即生效，并保存在 DSH 数据目录里。',
      sidebarSwitch: '在侧边栏显示',
      sidebarSwitchDesc: '开启后侧边栏会多出一个「版本回退」入口，点开就是这里的功能面板；关闭后入口立刻消失。',
      detailPageHint: '功能面板也固定出现在本插件的详情页「设置 → 插件」里。',
      openDetailHint: '设置 → 插件 → DeepSeek Harness 版本回退',
      refresh: '刷新',
      snapshotNow: '备份当前版本',
      snapshotDone: '快照已创建',
      checkVersions: '查看可回退版本',
      versionsFound: '个官方版本',
      download: '下载',
      redownload: '重新下载',
      downloading: '下载中',
      downloadStarted: '已开始下载',
      downloadFailed: '下载失败',
      install: '安装',
      installed: '已安装',
      stagedReady: '已暂存，退出 DSH 后自动切换',
      incomplete: '（不完整）',
      partialSources: '部分来源不可用',
      working: '处理中',
      versionsTitle: '官方可下载版本',
      expand: '展开',
      collapse: '收起',
      downloadHint: '点「下载」会在后台取回该版本的官方安装包、切出内嵌 7z 载荷并解压到缓存，全程不改动当前安装。下载完成后该行出现「安装」与「删除」。',
      snapshotsTitle: '已保存的版本快照',
      snapshotsStored: '快照数量',
      noSnapshots: '还没有快照。先“备份当前版本”，之后随时可以切回。',
      files: '个文件',
      unusable: '（不完整，不可用）',
      prepare: '准备回退',
      prepared: '已准备好回退',
      delete: '删除',
      deleted: '快照已删除',
      planTitle: '待执行的回退',
      planReady: '已校验，等待执行',
      scheduleAfterExit: '自动退出并完成回退',
      scheduled: '已排定，DSH 将自动退出、完成回退后重新打开',
      cancelPlan: '取消计划',
      cancelled: '已取消',
      runningNote: 'DSH 无法替换运行中的自身安装目录。点上面的按钮会立即拉起独立回退程序并自动退出 DSH，回退完成后再自动重新打开 DSH。',
      safetyNote: '回退前会完整备份当前安装并校验文件数与字节数一致；替换失败会自动恢复原版本。快照与配置存放在 DSH 数据目录，不在被替换的安装目录里。',
    };

    const EN = {
      sectionTitle: 'Version rollback',
      currentTitle: 'Current install',
      running: 'DSH is running',
      idle: 'Safe to replace',
      invalid: 'Invalid path',
      notAnInstall: ' (not a valid DSH install)',
      noInstallDir: 'No install directory set yet',
      displayTitle: 'Where it shows up',
      displayDesc: 'Pick where this plugin appears. Changes take effect at once and are saved in the DSH data directory.',
      sidebarSwitch: 'Show in the sidebar',
      sidebarSwitchDesc: 'On adds a "Version rollback" entry to the sidebar that opens this same panel; turning it off removes the entry straight away.',
      detailPageHint: 'The panel always appears on this plugin\'s own detail page under Settings → Plugins.',
      openDetailHint: 'Settings → Plugins → DeepSeek Harness version rollback',
      refresh: 'Refresh',
      snapshotNow: 'Snapshot current',
      snapshotDone: 'Snapshot created',
      checkVersions: 'List rollback targets',
      versionsFound: 'official versions',
      download: 'Download',
      redownload: 'Download again',
      downloading: 'Downloading',
      downloadStarted: 'Download started',
      downloadFailed: 'Download failed',
      install: 'Install',
      installed: 'Installed',
      stagedReady: 'Staged — DSH will quit, roll back, and reopen',
      incomplete: '(incomplete)',
      partialSources: 'Some sources unavailable',
      working: 'Working',
      versionsTitle: 'Official downloadable versions',
      expand: 'Show list',
      collapse: 'Hide list',
      downloadHint: 'Download fetches the official installer in the background, carves out its embedded 7z payload and unpacks it into the cache, leaving the current install untouched. When it finishes, Install and Delete appear on that row.',
      snapshotsTitle: 'Saved snapshots',
      snapshotsStored: 'Snapshots',
      noSnapshots: 'No snapshots yet. Take one now and you can always come back to it.',
      files: 'files',
      unusable: '(incomplete, unusable)',
      prepare: 'Prepare',
      prepared: 'Prepared',
      delete: 'Delete',
      deleted: 'Snapshot deleted',
      planTitle: 'Pending rollback',
      planReady: 'Verified, awaiting execution',
      scheduleAfterExit: 'Quit and roll back automatically',
      scheduled: 'Scheduled — DSH will quit, roll back, and reopen',
      cancelPlan: 'Cancel plan',
      cancelled: 'Cancelled',
      runningNote: 'DSH cannot replace its own install directory while running. The button above launches a detached helper and quits DSH immediately; after the swap completes, DSH is relaunched automatically.',
      safetyNote: 'Before swapping, the current install is fully backed up and verified by file count and byte total; a failed swap restores the original. Snapshots and config live in the DSH data directory, not inside the tree being replaced.',
    };

    return { inject, apply };
  },
});
