#!/usr/bin/env python3
"""Reproducible Tier 1 Playwright visual verification for agy-plugin-accounts i18n.

Simulates the real agy-daddy-host isolated-runtime contract:
- `ctx.state.get('state:host.locale@1')` returns a Promise
- `ctx.topbar.registerPopover` returns `{ toggle, dispose }` only (no `setTitle`)
- Language switching via `state:host.locale@1` disposes and re-registers the popover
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
    --ag-bg-card: #f6f8fa;
    --ag-border-card: rgba(31, 35, 40, 0.14);
    --ag-bg-btn: #ffffff;
    --ag-border-btn: rgba(31, 35, 40, 0.18);
    --ag-bg-accent: rgba(139, 92, 246, 0.12);
    --ag-border-accent: rgba(139, 92, 246, 0.45);
    --ag-text-accent: #6d28d9;
    --ag-bg-warn: rgba(245, 158, 11, 0.10);
    --ag-border-warn: rgba(217, 119, 6, 0.45);
    --ag-bg-danger: rgba(239, 68, 68, 0.08);
    --ag-border-danger: rgba(220, 38, 38, 0.42);
    --ag-text-danger: #b91c1c;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  }}
  [data-theme="dark"] {{
    --ag-bg: #161b22;
    --ag-fg: #e6edf3;
    --ag-border: rgba(240, 246, 252, 0.14);
    --ag-card: #21262d;
    --ag-text-primary: #ececef;
    --ag-text-secondary: #9ca3af;
    --ag-bg-card: rgba(255, 255, 255, 0.04);
    --ag-border-card: rgba(255, 255, 255, 0.12);
    --ag-bg-btn: rgba(255, 255, 255, 0.06);
    --ag-border-btn: rgba(255, 255, 255, 0.16);
    --ag-bg-accent: rgba(139, 92, 246, 0.16);
    --ag-border-accent: rgba(139, 92, 246, 0.50);
    --ag-text-accent: #c4b5fd;
    --ag-bg-warn: rgba(245, 158, 11, 0.12);
    --ag-border-warn: rgba(245, 158, 11, 0.45);
    --ag-bg-danger: rgba(239, 68, 68, 0.12);
    --ag-border-danger: rgba(239, 68, 68, 0.45);
    --ag-text-danger: #fca5a5;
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
    width: 380px;
    border: 1px solid var(--ag-border);
    border-radius: 12px;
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
    padding: 3px 9px;
    border-radius: 999px;
    border: 1px solid var(--ag-border);
    font-size: 11px;
    font-weight: 500;
    background: var(--ag-bg);
  }}
  .body {{
    padding: 12px 14px;
  }}
</style>
</head>
<body data-theme="light">
  <div class="shell">
    <div class="topbar">
      <span id="popover-title"></span>
      <span id="topbar-badge" class="badge"></span>
    </div>
    <div id="popover-host" class="body"></div>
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
const shadow = hostEl.attachShadow({{ mode: 'open' }});
let bodySlot = document.createElement('div');
shadow.appendChild(bodySlot);

const localeSubs = new Set();
let currentLocale = 'zh-CN';

const mockState = {{
  supported: true,
  platform: 'darwin',
  isRemoteSsh: false,
  activeSession: {{ authenticated: true, email: 'alice@example.com', tier: 'PRO' }},
  sessionDiagnostic: null,
  accounts: [
    {{ id: 'acc_1', slotId: 'slot_1', email: 'alice@example.com', label: 'Alice (Work)', vaultExists: true, isActive: true }},
    {{ id: 'acc_2', slotId: 'slot_2', email: 'bob@example.com', label: 'Bob (Personal)', vaultExists: true, isActive: false }}
  ],
  activeAccountId: 'acc_1',
  activeCliCount: 1,
  lastSwitchResult: null
}};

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
    // Match real isolated-runtime Promise behavior
    get: (k) => Promise.resolve(k === 'state:host.locale@1' ? {{ locale: currentLocale }} : null),
    subscribe: (k, fn) => {{
      if (k === 'state:host.locale@1') localeSubs.add(fn);
      return () => localeSubs.delete(fn);
    }}
  }},
  topbar: {{
    registerUnit(def) {{
      document.getElementById('topbar-badge').textContent = def.label;
      return () => {{}};
    }},
    async updateUnit(_id, patch) {{
      if (patch.label !== undefined) document.getElementById('topbar-badge').textContent = patch.label;
    }},
    // Real host contract: returns {{ toggle, dispose }} only (no setTitle)
    registerPopover(def) {{
      document.getElementById('popover-title').textContent = def.title;
      bodySlot.innerHTML = '';
      def.render(bodySlot);
      return {{
        toggle() {{}},
        dispose() {{
          bodySlot.innerHTML = '';
          document.getElementById('popover-title').textContent = '';
        }}
      }};
    }}
  }},
  bridge: {{
    async post(route) {{
      if (route === '/state') return mockState;
      if (route === '/add-new-account') {{
        if (window.__addResolveMode === 'pending') {{
          return await new Promise((resolve) => {{
            window.__resolveAdd = resolve;
          }});
        }}
        const newAcc = {{
          id: 'acc_3',
          slotId: 'slot_3',
          email: 'carol@example.com',
          label: 'carol@example.com',
          vaultExists: true,
          isActive: false
        }};
        if (!mockState.accounts.some((a) => a.email === 'carol@example.com')) {{
          mockState.accounts.push(newAcc);
        }}
        return {{ ok: true, mode: 'add-new', account: newAcc }};
      }}
      if (route === '/add-cancel') {{
        if (window.__resolveAdd) {{
          window.__resolveAdd({{ ok: false, code: 'ADD_ACCOUNT_CANCELLED' }});
          window.__resolveAdd = null;
        }}
        return {{ ok: true, code: 'ADD_ACCOUNT_CANCELLED' }};
      }}
      if (route === '/switch-account') {{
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
window.__triggerCliBlock = async () => {{
  const btns = Array.from(shadow.querySelectorAll('button'));
  const sw = btns.find((b) => !b.disabled && (b.textContent === '切换' || b.textContent === 'Switch'));
  if (sw) sw.click();
  await new Promise((r) => setTimeout(r, 30));
  const btns2 = Array.from(shadow.querySelectorAll('button'));
  const ok = btns2.find((b) => b.textContent === '确认冷切换' || b.textContent === 'Confirm Cold Switch');
  if (ok) ok.click();
  await new Promise((r) => setTimeout(r, 50));
}};
window.__triggerAddInProgress = async () => {{
  window.__addResolveMode = 'pending';
  const btns = Array.from(shadow.querySelectorAll('button'));
  const add = btns.find((b) => !b.disabled && (b.textContent === '添加新账号' || b.textContent === 'Add New Account'));
  if (add) add.click();
  await new Promise((r) => setTimeout(r, 60));
}};
window.__finishAddSuccess = async () => {{
  if (window.__resolveAdd) {{
    const newAcc = {{
      id: 'acc_3',
      slotId: 'slot_3',
      email: 'carol@example.com',
      label: 'carol@example.com',
      vaultExists: true,
      isActive: false
    }};
    if (!mockState.accounts.some((a) => a.email === 'carol@example.com')) {{
      mockState.accounts.push(newAcc);
    }}
    window.__resolveAdd({{ ok: true, mode: 'add-new', account: newAcc }});
    window.__resolveAdd = null;
  }} else {{
    window.__addResolveMode = 'success';
    const btns = Array.from(shadow.querySelectorAll('button'));
    const add = btns.find((b) => !b.disabled && (b.textContent === '添加新账号' || b.textContent === 'Add New Account'));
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
    parser.add_argument('--scenario', choices=['cli-block', 'add-account', 'all'], default='cli-block')
    args = parser.parse_args()

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    html = build_harness_html()

    results = []
    with tempfile.TemporaryDirectory() as tmpdir:
        html_path = Path(tmpdir) / 'harness.html'
        html_path.write_text(html, 'utf-8')

        with sync_playwright() as p:
            browser = p.chromium.launch()
            page = browser.new_page(viewport={'width': 440, 'height': 620}, device_scale_factor=2)
            page_errors = []
            page.on('pageerror', lambda err: page_errors.append(str(err)))
            page.goto(html_path.as_uri())
            page.evaluate('window.__mountReady')
            page.wait_for_timeout(120)

            scenarios = ['cli-block', 'add-in-progress', 'add-success'] if args.scenario == 'all' else (
                ['add-in-progress', 'add-success'] if args.scenario == 'add-account' else ['cli-block']
            )

            for sc in scenarios:
                if sc == 'cli-block':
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
                        prefix = 'accounts' if sc == 'cli-block' else f'accounts-{sc}'
                        shot = out_dir / f'{prefix}-{loc}-{theme}.png'
                        page.locator('.shell').screenshot(path=str(shot))
                        text = page.evaluate("""() => ({
                          title: document.getElementById('popover-title').textContent,
                          badge: document.getElementById('topbar-badge').textContent,
                          body: document.getElementById('popover-host').shadowRoot.textContent
                        })""")
                        if loc == 'zh-CN':
                            assert '多账号冷切换' in text['title'], text['title']
                            if sc == 'cli-block':
                                assert '检测到 1 个正在运行的 agy CLI 进程' in text['body'], text['body']
                                assert 'Detected 1 running agy CLI process' not in text['body'], text['body']
                            elif sc == 'add-in-progress':
                                assert '等待浏览器完成 Google 授权' in text['body'], text['body']
                                assert '取消认证' in text['body'], text['body']
                            elif sc == 'add-success':
                                assert 'carol@example.com' in text['body'], text['body']
                                assert '点击「切换」即可生效' in text['body'], text['body']
                        else:
                            assert 'Multi-Account Cold Switcher' in text['title'], text['title']
                            if sc == 'cli-block':
                                assert 'Detected 1 running agy CLI process(es)' in text['body'], text['body']
                            elif sc == 'add-in-progress':
                                assert 'Waiting for browser Google sign-in' in text['body'], text['body']
                                assert 'Cancel Sign-In' in text['body'], text['body']
                            elif sc == 'add-success':
                                assert 'carol@example.com' in text['body'], text['body']
                                assert 'Click Switch to activate it' in text['body'], text['body']
                            assert not re.search(r'[\u4e00-\u9fff]', text['title'] + text['body']), text
                        assert not re.search(r'\{[a-zA-Z0-9_]+\}', text['body']), text['body']
                        results.append({
                            'scenario': sc,
                            'locale': loc,
                            'theme': theme,
                            'screenshot': str(shot),
                            'title': text['title'],
                            'badge': text['badge']
                        })

            browser.close()

    assert len(page_errors) == 0, f'pageErrors: {page_errors}'
    print(json.dumps({'ok': True, 'pageErrors': len(page_errors), 'captures': results}, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
