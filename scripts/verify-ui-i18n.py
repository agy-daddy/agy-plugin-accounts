#!/usr/bin/env python3
"""Reproducible Tier 1 Playwright visual verification for agy-plugin-accounts.

Verifies:
- Dual-app overview (Antigravity GUI + agy CLI) and simultaneous multi-account list
- Topbar capsule click toggle and simulated /panel-events wakeup (settings / tray)
- Per-app switching confirmations and localized error feedback
- Filter switching (All / GUI / CLI)
- zh-CN / en and light / dark theme rendering with zero page errors and zero overflow
"""

import argparse
import json
import re
import tempfile
from pathlib import Path
from playwright.sync_api import sync_playwright

REPO_DIR = Path(__file__).resolve().parent.parent


def build_harness_html() -> str:
    zh_dict = (REPO_DIR / 'locales/zh-CN.json').read_text('utf-8')
    en_dict = (REPO_DIR / 'locales/en.json').read_text('utf-8')
    styles_js = (REPO_DIR / 'src/styles.js').read_text('utf-8')
    i18n_js = (REPO_DIR / 'src/i18n.js').read_text('utf-8')
    renderer_js = (REPO_DIR / 'src/renderer.js').read_text('utf-8')

    return f"""<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  :root {{
    --ag-bg: #ffffff;
    --ag-fg: #1f2328;
    --ag-border: rgba(31, 35, 40, 0.14);
    --ag-card: #f6f8fa;
    --ag-text-primary: #1f2328;
    --ag-text-secondary: #57606a;
    --ag-text-muted: #57606a;
    --ag-bg-card: #f6f8fa;
    --ag-bg-subcard: rgba(31, 35, 40, 0.04);
    --ag-border-card: rgba(31, 35, 40, 0.14);
    --ag-bg-btn: #ffffff;
    --ag-border-btn: rgba(31, 35, 40, 0.18);
    --ag-bg-accent: rgba(139, 92, 246, 0.12);
    --ag-border-accent: rgba(139, 92, 246, 0.45);
    --ag-text-accent: #6d28d9;
    --ag-bg-warn: rgba(245, 158, 11, 0.10);
    --ag-border-warn: rgba(217, 119, 6, 0.45);
    --ag-text-warn: #b45309;
    --ag-bg-danger: rgba(239, 68, 68, 0.08);
    --ag-border-danger: rgba(220, 38, 38, 0.42);
    --ag-text-danger: #b91c1c;
    --ag-color-success: #16a34a;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  }}
  [data-theme="dark"] {{
    --ag-bg: #161b22;
    --ag-fg: #e6edf3;
    --ag-border: rgba(240, 246, 252, 0.14);
    --ag-card: #21262d;
    --ag-text-primary: #ececef;
    --ag-text-secondary: #9ca3af;
    --ag-text-muted: #9ca3af;
    --ag-bg-card: rgba(255, 255, 255, 0.04);
    --ag-bg-subcard: rgba(255, 255, 255, 0.04);
    --ag-border-card: rgba(255, 255, 255, 0.12);
    --ag-bg-btn: rgba(255, 255, 255, 0.06);
    --ag-border-btn: rgba(255, 255, 255, 0.16);
    --ag-bg-accent: rgba(139, 92, 246, 0.16);
    --ag-border-accent: rgba(139, 92, 246, 0.50);
    --ag-text-accent: #c4b5fd;
    --ag-bg-warn: rgba(245, 158, 11, 0.12);
    --ag-border-warn: rgba(245, 158, 11, 0.45);
    --ag-text-warn: #fbbf24;
    --ag-bg-danger: rgba(239, 68, 68, 0.12);
    --ag-border-danger: rgba(239, 68, 68, 0.45);
    --ag-text-danger: #fca5a5;
    --ag-color-success: #4ade80;
  }}
  body {{
    margin: 0;
    padding: 20px;
    background: var(--ag-bg);
    color: var(--ag-fg);
    display: flex;
    justify-content: center;
  }}
  .shell {{
    width: 408px;
    border: 1px solid var(--ag-border);
    border-radius: 14px;
    background: var(--ag-bg);
    box-shadow: 0 8px 28px rgba(0, 0, 0, 0.18);
    overflow: hidden;
  }}
  .topbar {{
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 10px 14px;
    border-bottom: 1px solid var(--ag-border);
    background: var(--ag-card);
    font-size: 13px;
    font-weight: 600;
  }}
  .badge {{
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 9px;
    border-radius: 999px;
    border: 1px solid var(--ag-border);
    font-size: 11px;
    font-weight: 500;
    color: var(--ag-text-primary);
    background: var(--ag-bg);
    cursor: pointer;
  }}
  .body {{
    padding: 12px 14px;
  }}
  .body[hidden] {{
    display: none;
  }}
</style>
</head>
<body data-theme="light">
  <div class="shell">
    <div class="topbar">
      <span id="popover-title"></span>
      <button id="topbar-badge" type="button" class="badge"></button>
    </div>
    <div id="popover-host" class="body" hidden></div>
  </div>
<script>
const __modules = {{}};
function __define(name, fn) {{
  const mod = {{ exports: {{}} }};
  fn(mod, mod.exports);
  __modules[name] = mod.exports;
}}
function require(id) {{
  if (id === '../locales/zh-CN.json') return {zh_dict};
  if (id === '../locales/en.json') return {en_dict};
  if (id === './styles') return __modules['styles'];
  if (id === './i18n') return __modules['i18n'];
  throw new Error('Unknown module: ' + id);
}}

__define('styles', function(module, exports) {{
{styles_js}
}});
__define('i18n', function(module, exports) {{
{i18n_js}
}});
__define('renderer', function(module, exports) {{
{renderer_js}
}});

const renderer = __modules['renderer'];
const hostEl = document.getElementById('popover-host');
const badgeEl = document.getElementById('topbar-badge');
const shadow = hostEl.attachShadow({{ mode: 'open' }});
let bodySlot = document.createElement('div');
shadow.appendChild(bodySlot);

const localeSubs = new Set();
let currentLocale = 'zh-CN';
let popoverOnToggle = null;
let panelSeq = 0;
let resolvePanelWaiter = null;

const mockState = {{
  supported: true,
  platform: 'darwin',
  isRemoteSsh: false,
  officialSlotExists: true,
  activeSession: {{ authenticated: true, email: 'bob@example.com', tier: 'PRO' }},
  sessionDiagnostic: null,
  accounts: [
    {{ id: 'cli_1', slotId: 'slot_c1', email: 'alice@example.com', label: 'Alice Work', tier: 'PRO', vaultExists: true, isActive: false }},
    {{ id: 'cli_2', slotId: 'slot_c2', email: 'bob@example.com', label: 'Bob Personal', tier: 'PRO', vaultExists: true, isActive: true }},
    {{ id: 'cli_3', slotId: 'slot_c3', email: 'carol@example.com', label: 'Carol CLI', tier: 'STANDARD', vaultExists: true, isActive: false }}
  ],
  cli: {{
    officialSlotExists: true,
    activeSession: {{ authenticated: true, email: 'bob@example.com', tier: 'PRO' }},
    sessionDiagnostic: null,
    accounts: [
      {{ id: 'cli_1', slotId: 'slot_c1', email: 'alice@example.com', label: 'Alice Work', tier: 'PRO', vaultExists: true, isActive: false }},
      {{ id: 'cli_2', slotId: 'slot_c2', email: 'bob@example.com', label: 'Bob Personal', tier: 'PRO', vaultExists: true, isActive: true }},
      {{ id: 'cli_3', slotId: 'slot_c3', email: 'carol@example.com', label: 'Carol CLI', tier: 'STANDARD', vaultExists: true, isActive: false }}
    ],
    activeAccountId: 'cli_2'
  }},
  gui: {{
    dbExists: true,
    activeSession: {{ authenticated: true, email: 'alice@example.com', name: 'Alice Work', tier: 'PRO', hasAuthToken: true }},
    accounts: [
      {{ id: 'gui_1', slotId: 'slot_g1', email: 'alice@example.com', label: 'Alice Work', tier: 'PRO', vaultExists: true, isActive: true }},
      {{ id: 'gui_2', slotId: 'slot_g2', email: 'bob@example.com', label: 'Bob Personal', tier: 'PRO', vaultExists: true, isActive: false }},
      {{ id: 'gui_4', slotId: 'slot_g4', email: 'dave@example.com', label: 'Dave GUI', tier: 'STANDARD', vaultExists: true, isActive: false }}
    ],
    activeAccountId: 'gui_1'
  }},
  activeCliCount: 1,
  activeGuiCount: 1,
  addingAccount: false,
  lastSwitchResult: null,
  panelOpenSeq: 0,
  pendingPanelRequest: null
}};

function setPopoverOpen(open) {{
  hostEl.hidden = !open;
  if (typeof popoverOnToggle === 'function') popoverOnToggle(open);
  return open;
}}

const ctx = {{
  styles: {{
    inject(css) {{
      const s = document.createElement('style');
      s.textContent = css;
      shadow.prepend(s);
      return () => s.remove();
    }}
  }},
  settings: {{
    get: () => ({{ showTopbarBadge: true }}),
    onChange: () => () => {{}}
  }},
  state: {{
    get: (k) => Promise.resolve(k === 'state:host.locale@1' ? {{ locale: currentLocale }} : null),
    subscribe: (k, fn) => {{
      if (k === 'state:host.locale@1') localeSubs.add(fn);
      return () => localeSubs.delete(fn);
    }}
  }},
  topbar: {{
    registerUnit(def) {{
      badgeEl.textContent = def.badge ? `${{def.label}} (${{def.badge}})` : def.label;
      badgeEl.title = def.title || '';
      badgeEl.onclick = () => def.onClick && def.onClick();
      return () => {{}};
    }},
    async updateUnit(_id, patch) {{
      const lbl = patch.label ?? '';
      badgeEl.textContent = patch.badge ? `${{lbl}} (${{patch.badge}})` : lbl;
      if (patch.title) badgeEl.title = patch.title;
    }},
    registerPopover(def) {{
      document.getElementById('popover-title').textContent = def.title;
      popoverOnToggle = def.onToggle || null;
      bodySlot.innerHTML = '';
      def.render(bodySlot);
      return {{
        toggle(force) {{
          const next = typeof force === 'boolean' ? force : hostEl.hidden;
          return setPopoverOpen(next);
        }},
        dispose() {{
          bodySlot.innerHTML = '';
          document.getElementById('popover-title').textContent = '';
        }}
      }};
    }}
  }},
  bridge: {{
    async post(route, payload, opts) {{
      if (route === '/state') return {{ ...mockState, panelOpenSeq: panelSeq }};
      if (route === '/panel-events') {{
        return await new Promise((resolve) => {{
          if (opts && opts.signal) {{
            opts.signal.addEventListener('abort', () => resolve({{ ok: true, channel: 'accounts-panel-events', closed: true }}));
          }}
          resolvePanelWaiter = resolve;
        }});
      }}
      if (route === '/add-new-account') {{
        if (window.__addResolveMode === 'pending') {{
          return await new Promise((resolve) => {{
            window.__resolveAdd = resolve;
          }});
        }}
        const newAcc = {{
          id: 'cli_5',
          slotId: 'slot_c5',
          email: 'eve@example.com',
          label: 'Eve CLI',
          tier: 'STANDARD',
          vaultExists: true,
          isActive: false
        }};
        if (!mockState.cli.accounts.some((a) => a.email === 'eve@example.com')) {{
          mockState.cli.accounts.push(newAcc);
          mockState.accounts.push(newAcc);
        }}
        return {{ ok: true, mode: 'add-new', pool: 'cli', account: newAcc }};
      }}
      if (route === '/add-cancel') {{
        if (window.__resolveAdd) {{
          window.__resolveAdd({{ ok: false, code: 'ADD_ACCOUNT_CANCELLED' }});
          window.__resolveAdd = null;
        }}
        return {{ ok: true, code: 'ADD_ACCOUNT_CANCELLED' }};
      }}
      if (route === '/switch-account') {{
        if (payload && payload.pool === 'gui') {{
          return {{ ok: true, mode: 'gui-switch', pool: 'gui', targetEmail: 'bob@example.com', relaunched: true }};
        }}
        return {{
          ok: false,
          code: 'ACTIVE_CLI_PROCESS',
          count: 1,
          pids: [4242],
          error: 'Detected 1 running agy CLI process(es). Stop them before cold switching.'
        }};
      }}
      return {{ ok: true }};
    }}
  }}
}};

window.__addResolveMode = 'success';
window.__resolveAdd = null;
window.__setLocale = (loc) => {{
  currentLocale = loc;
  for (const fn of localeSubs) fn({{ locale: loc }});
}};
window.__setTheme = (theme) => {{
  document.body.setAttribute('data-theme', theme);
}};
window.__triggerExternalOpen = async (source) => {{
  panelSeq += 1;
  const req = {{ seq: panelSeq, source, pool: null, at: Date.now() }};
  if (resolvePanelWaiter) {{
    const fn = resolvePanelWaiter;
    resolvePanelWaiter = null;
    fn({{ ok: true, channel: 'accounts-panel-events', seq: panelSeq, request: req, state: mockState }});
  }}
  await new Promise((r) => setTimeout(r, 80));
}};
window.__triggerCliBlock = async () => {{
  const sw = shadow.querySelector('[data-account-email="alice@example.com"] [data-action="switch-cli"]');
  if (sw) sw.click();
  await new Promise((r) => setTimeout(r, 40));
  const ok = shadow.querySelector('[data-action="confirm-switch-cli"]');
  if (ok) ok.click();
  await new Promise((r) => setTimeout(r, 60));
}};
window.__triggerAddInProgress = async () => {{
  window.__addResolveMode = 'pending';
  const add = shadow.querySelector('[data-action="add-cli"]');
  if (add) add.click();
  await new Promise((r) => setTimeout(r, 60));
}};
window.__finishAddSuccess = async () => {{
  if (window.__resolveAdd) {{
    const newAcc = {{
      id: 'cli_5',
      slotId: 'slot_c5',
      email: 'eve@example.com',
      label: 'Eve CLI',
      tier: 'STANDARD',
      vaultExists: true,
      isActive: false
    }};
    if (!mockState.cli.accounts.some((a) => a.email === 'eve@example.com')) {{
      mockState.cli.accounts.push(newAcc);
      mockState.accounts.push(newAcc);
    }}
    window.__resolveAdd({{ ok: true, mode: 'add-new', pool: 'cli', account: newAcc }});
    window.__resolveAdd = null;
  }} else {{
    window.__addResolveMode = 'success';
    const add = shadow.querySelector('[data-action="add-cli"]');
    if (add) add.click();
  }}
  await new Promise((r) => setTimeout(r, 80));
}};

window.__mountReady = renderer.mount(ctx);
</script>
</body>
</html>
"""


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument('--out-dir', default=str(REPO_DIR / 'tmp-screenshots'))
    parser.add_argument('--scenario', choices=['dual-overview', 'cli-block', 'add-account', 'all'], default='all')
    parser.add_argument('--executable-path', default=None)
    args = parser.parse_args()

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    html = build_harness_html()

    results = []
    with tempfile.TemporaryDirectory() as tmpdir:
        html_path = Path(tmpdir) / 'harness.html'
        html_path.write_text(html, 'utf-8')

        with sync_playwright() as p:
            launch_kwargs = {'executable_path': args.executable_path} if args.executable_path else {}
            browser = p.chromium.launch(**launch_kwargs)
            page = browser.new_page(viewport={'width': 480, 'height': 760}, device_scale_factor=2)
            page_errors = []
            page.on('pageerror', lambda err: page_errors.append(str(err)))
            page.goto(html_path.as_uri())
            page.evaluate('window.__mountReady')
            page.wait_for_timeout(120)

            # Verify topbar badge click opens and closes panel
            page.locator('#topbar-badge').click()
            page.wait_for_timeout(80)
            assert page.evaluate('document.getElementById("popover-host").hidden === false'), 'Topbar badge did not open panel'
            page.locator('#topbar-badge').click()
            page.wait_for_timeout(60)
            assert page.evaluate('document.getElementById("popover-host").hidden === true'), 'Topbar badge did not close panel'

            # Verify external settings / tray wakeup opens the exact same panel
            page.evaluate('window.__triggerExternalOpen("settings")')
            assert page.evaluate('document.getElementById("popover-host").hidden === false'), 'Settings signal did not open panel'
            page.locator('#topbar-badge').click()
            page.wait_for_timeout(60)
            page.evaluate('window.__triggerExternalOpen("tray")')
            assert page.evaluate('document.getElementById("popover-host").hidden === false'), 'Tray signal did not open panel'

            if args.scenario == 'all':
                scenarios = ['dual-overview', 'cli-block', 'add-in-progress', 'add-success']
            elif args.scenario == 'add-account':
                scenarios = ['add-in-progress', 'add-success']
            else:
                scenarios = [args.scenario]

            for sc in scenarios:
                if sc == 'dual-overview':
                    # Verify filtering works and revert to All
                    assert page.evaluate('document.getElementById("popover-host").shadowRoot.querySelectorAll("[data-account-email]").length') == 4
                    page.evaluate('document.getElementById("popover-host").shadowRoot.querySelector("[data-filter=\\"gui\\"]").click()')
                    page.wait_for_timeout(40)
                    assert page.evaluate('document.getElementById("popover-host").shadowRoot.querySelectorAll("[data-account-email]").length') == 3
                    page.evaluate('document.getElementById("popover-host").shadowRoot.querySelector("[data-filter=\\"cli\\"]").click()')
                    page.wait_for_timeout(40)
                    assert page.evaluate('document.getElementById("popover-host").shadowRoot.querySelectorAll("[data-account-email]").length') == 3
                    page.evaluate('document.getElementById("popover-host").shadowRoot.querySelector("[data-filter=\\"all\\"]").click()')
                elif sc == 'cli-block':
                    page.evaluate('window.__triggerCliBlock()')
                elif sc == 'add-in-progress':
                    page.evaluate('window.__triggerAddInProgress()')
                elif sc == 'add-success':
                    page.evaluate('window.__finishAddSuccess()')
                page.wait_for_timeout(100)

                for loc in ['zh-CN', 'en']:
                    page.evaluate(f'window.__setLocale({json.dumps(loc)})')
                    page.wait_for_timeout(80)
                    for theme in ['light', 'dark']:
                        page.evaluate(f'window.__setTheme({json.dumps(theme)})')
                        page.wait_for_timeout(80)
                        shot = out_dir / f'accounts-{sc}-{loc}-{theme}.png'
                        page.locator('.shell').screenshot(path=str(shot))
                        metrics = page.evaluate("""() => {
                          const sr = document.getElementById('popover-host').shadowRoot;
                          const root = sr.querySelector('.agy-acc-root');
                          return {
                            title: document.getElementById('popover-title').textContent,
                            badge: document.getElementById('topbar-badge').textContent,
                            body: sr.textContent,
                            overflowX: root ? (root.scrollWidth - root.clientWidth) : 0
                          };
                        }""")
                        assert metrics['overflowX'] <= 2, f'Horizontal overflow {metrics["overflowX"]}px in {sc}/{loc}/{theme}'
                        if loc == 'zh-CN':
                            assert '多账号管理' in metrics['title'], metrics['title']
                            assert '各应用当前账户' in metrics['body'], metrics['body']
                            if sc == 'cli-block':
                                assert '检测到 1 个正在运行的 agy CLI 进程' in metrics['body'], metrics['body']
                            elif sc == 'add-in-progress':
                                assert '等待浏览器完成 Google 授权' in metrics['body'], metrics['body']
                                assert '取消认证' in metrics['body'], metrics['body']
                            elif sc == 'add-success':
                                assert 'eve@example.com' in metrics['body'], metrics['body']
                                assert '点击「切换」即可生效' in metrics['body'], metrics['body']
                        else:
                            assert 'Multi-Account Manager' in metrics['title'], metrics['title']
                            assert 'Active Accounts by App' in metrics['body'], metrics['body']
                            if sc == 'cli-block':
                                assert 'Detected 1 running agy CLI process(es)' in metrics['body'], metrics['body']
                            elif sc == 'add-in-progress':
                                assert 'Waiting for browser Google sign-in' in metrics['body'], metrics['body']
                                assert 'Cancel Sign-In' in metrics['body'], metrics['body']
                            elif sc == 'add-success':
                                assert 'eve@example.com' in metrics['body'], metrics['body']
                                assert 'Click Switch to activate it' in metrics['body'], metrics['body']
                            assert not re.search(r'[\u4e00-\u9fff]', metrics['title'] + metrics['body']), metrics
                        assert not re.search(r'\{[a-zA-Z0-9_]+\}', metrics['body']), metrics['body']
                        results.append({
                            'scenario': sc,
                            'locale': loc,
                            'theme': theme,
                            'screenshot': str(shot),
                            'title': metrics['title'],
                            'badge': metrics['badge'],
                            'overflowX': metrics['overflowX']
                        })

            browser.close()

    assert len(page_errors) == 0, f'pageErrors: {page_errors}'
    print(json.dumps({'ok': True, 'pageErrors': len(page_errors), 'captures': results}, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
