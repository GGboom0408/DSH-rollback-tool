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
      const plan = state?.plan;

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
        versions && versions.length
          ? h(
              'div',
              { style: S.card },
              h('p', { style: S.title }, t('versionsTitle')),
              h(
                'p',
                { style: S.desc },
                versions.slice(0, 12).map((v) => v.version).join('  ·  ') +
                  (versions.length > 12 ? `  …  (+${versions.length - 12})` : '')
              ),
              h('p', { style: { ...S.note, marginTop: 10 } }, t('downloadHint'))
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

    const inject = ['slots', 'locale'];

    function apply(ctx) {
      const NS = 'dsh-rollback-tool';
      ctx.effect(() => ctx.locale.register(NS, { zh: ZH, en: EN }), `${NS}: copy`);
      const t = ctx.locale.bind(NS);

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
    }

    const ZH = {
      sectionTitle: '版本回退',
      currentTitle: '当前安装',
      running: 'DSH 正在运行',
      idle: '可安全替换',
      invalid: '路径无效',
      notAnInstall: '（不是有效的 DSH 安装目录）',
      noInstallDir: '还没有设置安装目录',
      refresh: '刷新',
      snapshotNow: '备份当前版本',
      snapshotDone: '快照已创建',
      checkVersions: '查看可回退版本',
      versionsFound: '个官方版本',
      partialSources: '部分来源不可用',
      working: '处理中',
      versionsTitle: '官方可下载版本',
      downloadHint: '下载与解压请让助手执行：dsh_rollback_download_version。下载会先切出安装包内嵌的 7z 载荷再解压，不改动当前安装。',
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
      scheduleAfterExit: '退出 DSH 后自动执行',
      scheduled: '已排定，退出 DSH 后自动完成',
      cancelPlan: '取消计划',
      cancelled: '已取消',
      runningNote: 'DSH 运行中无法替换自身安装目录。点上面的按钮后，独立进程会等你完全退出 DSH 再完成替换。',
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
      refresh: 'Refresh',
      snapshotNow: 'Snapshot current',
      snapshotDone: 'Snapshot created',
      checkVersions: 'List rollback targets',
      versionsFound: 'official versions',
      partialSources: 'Some sources unavailable',
      working: 'Working',
      versionsTitle: 'Official downloadable versions',
      downloadHint: 'Ask the agent to run dsh_rollback_download_version. It carves the embedded 7z payload out of the installer and unpacks it without touching the current install.',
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
      scheduleAfterExit: 'Run after DSH exits',
      scheduled: 'Scheduled — completes after DSH exits',
      cancelPlan: 'Cancel plan',
      cancelled: 'Cancelled',
      runningNote: 'DSH cannot replace its own install directory while running. The button above hands the plan to a detached process that waits until you fully quit DSH.',
      safetyNote: 'Before swapping, the current install is fully backed up and verified by file count and byte total; a failed swap restores the original. Snapshots and config live in the DSH data directory, not inside the tree being replaced.',
    };

    return { inject, apply };
  },
});
