'use strict';

const ACCOUNTS_STYLES = `
/* agy-plugin-accounts styles (spacious 2-column layout, calm neutral default + configurable accent) */

.ag-panel[data-agy-popover="community.accounts:accounts-popover"] {
  width: min(780px, calc(100vw - 24px));
}

.ag-panel[data-agy-popover="community.accounts:accounts-popover"] > .ag-panel-head {
  padding: 10px 16px;
}

.ag-panel[data-agy-popover="community.accounts:accounts-popover"] > .ag-panel-head .ag-panel-title {
  font-size: 15px;
}

.ag-panel[data-agy-popover="community.accounts:accounts-popover"] > .ag-panel-body {
  padding: 10px 16px 14px;
}

.agy-acc-root {
  --agy-acc-accent: var(--ag-text-primary, #e4e4e7);
  --agy-acc-accent-border: var(--ag-border-card, rgba(255, 255, 255, 0.24));
  --agy-acc-accent-bg: var(--ag-bg-control, rgba(255, 255, 255, 0.09));
  --agy-acc-accent-bg-soft: rgba(255, 255, 255, 0.03);
  display: flex;
  flex-direction: column;
  gap: 12px;
  width: 100%;
  min-width: 0;
  max-width: 100%;
  box-sizing: border-box;
  color: var(--ag-text-primary, #ececef);
  font-size: 12px;
  line-height: 1.45;
}

.agy-acc-root *,
.agy-acc-root *::before,
.agy-acc-root *::after {
  box-sizing: border-box;
}

.agy-acc-banner {
  padding: 9px 12px;
  border-radius: 9px;
  border: 1px solid var(--ag-border-card, rgba(255, 255, 255, 0.12));
  background: var(--ag-bg-card, rgba(255, 255, 255, 0.04));
  color: var(--ag-text-primary, #ececef);
  font-size: 12px;
  line-height: 1.4;
  word-break: break-word;
}

.agy-acc-banner--warn {
  border-color: var(--ag-border-warn, rgba(245, 158, 11, 0.45));
  background: var(--ag-bg-warn, rgba(245, 158, 11, 0.10));
}

.agy-acc-banner--error {
  border-color: var(--ag-border-danger, rgba(239, 68, 68, 0.45));
  background: var(--ag-bg-danger, rgba(239, 68, 68, 0.10));
  color: var(--ag-text-danger, #fca5a5);
}

.agy-acc-banner--ok {
  border-color: var(--agy-acc-accent-border);
  background: var(--agy-acc-accent-bg);
}

.agy-acc-top-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 10px;
  min-width: 0;
}

.agy-acc-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.agy-acc-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

.agy-acc-section-title {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--ag-text-muted, var(--ag-text-secondary, #a1a1aa));
  letter-spacing: 0.01em;
}

.agy-acc-apps-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

.agy-acc-app-card {
  display: flex;
  flex-direction: column;
  gap: 7px;
  min-width: 0;
  padding: 10px 13px;
  border-radius: 10px;
  background: var(--ag-bg-card, rgba(255, 255, 255, 0.025));
  border: 1px solid var(--ag-border-card, rgba(255, 255, 255, 0.09));
}

.agy-acc-app-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}

.agy-acc-app-title-wrap {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.agy-acc-app-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.02em;
  flex-shrink: 0;
  border: 1px solid var(--ag-border-card, rgba(255, 255, 255, 0.12));
  background: var(--ag-bg-subcard, rgba(255, 255, 255, 0.05));
  color: var(--ag-text-secondary, #d4d4dc);
}

.agy-acc-app-badge--gui,
.agy-acc-app-badge--cli {
  border-color: var(--ag-border-card, rgba(255, 255, 255, 0.12));
  background: var(--ag-bg-subcard, rgba(255, 255, 255, 0.05));
  color: var(--ag-text-primary, #ececef);
}

.agy-acc-app-name {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--ag-text-primary, #ececef);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.agy-acc-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  flex-shrink: 0;
}

.agy-acc-dot--on {
  background: var(--agy-acc-accent);
}

.agy-acc-dot--off {
  background: var(--ag-text-muted, var(--ag-text-secondary, #71717a));
  opacity: 0.45;
}

.agy-acc-app-email {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--ag-text-primary, #ececef);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.agy-acc-app-meta {
  font-size: 11px;
  color: var(--ag-text-muted, var(--ag-text-secondary, #a1a1aa));
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.agy-acc-app-meta--warn {
  color: var(--ag-text-warn, #f59e0b);
}

.agy-acc-app-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.agy-acc-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 13px;
  border-radius: 10px;
  background: var(--ag-bg-card, rgba(255, 255, 255, 0.025));
  border: 1px solid var(--ag-border-card, rgba(255, 255, 255, 0.09));
}

.agy-acc-row-between {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

.agy-acc-title-group {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1 1 auto;
}

.agy-acc-title-line {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.agy-acc-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--ag-text-primary, #ececef);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.agy-acc-muted {
  font-size: 11.5px;
  color: var(--ag-text-muted, var(--ag-text-secondary, #a1a1aa));
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.agy-acc-empty {
  font-size: 11.5px;
  color: var(--ag-text-muted, var(--ag-text-secondary, #a1a1aa));
  line-height: 1.5;
  white-space: normal;
}

.agy-acc-filter-bar {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 3px;
  border-radius: 9px;
  border: 1px solid var(--ag-border-card, rgba(255, 255, 255, 0.10));
  background: var(--ag-bg-subcard, rgba(255, 255, 255, 0.025));
  flex-shrink: 0;
}

.agy-acc-filter-btn {
  padding: 4px 10px;
  border-radius: 6px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--ag-text-muted, var(--ag-text-secondary, #a1a1aa));
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}

.agy-acc-filter-btn--active {
  border-color: var(--agy-acc-accent-border);
  background: var(--agy-acc-accent-bg);
  color: var(--ag-text-primary, #ececef);
  font-weight: 600;
}

.agy-acc-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.agy-acc-list {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
  max-height: 430px;
  overflow-y: auto;
  min-width: 0;
}

.agy-acc-list > .agy-acc-card {
  grid-column: 1 / -1;
}

.agy-acc-item {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  padding: 11px 12px;
  border-radius: 10px;
  border: 1px solid var(--ag-border-card, rgba(255, 255, 255, 0.09));
  background: var(--ag-bg-card, rgba(255, 255, 255, 0.025));
}

.agy-acc-item--active {
  border-color: var(--agy-acc-accent-border);
  background: var(--agy-acc-accent-bg-soft);
}

.agy-acc-app-rows {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}

.agy-acc-app-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
  padding: 6px 8px;
  border-radius: 7px;
  border: 1px solid var(--ag-border-card, rgba(255, 255, 255, 0.07));
  background: var(--ag-bg-subcard, rgba(255, 255, 255, 0.025));
}

.agy-acc-app-row--empty {
  border-style: dashed;
  border-color: var(--ag-border-card, rgba(255, 255, 255, 0.09));
  background: transparent;
}

.agy-acc-app-row-info {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1 1 auto;
}

.agy-acc-app-row-actions {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
}

.agy-acc-pill {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 500;
  flex-shrink: 0;
  background: var(--ag-bg-subcard, rgba(255, 255, 255, 0.05));
  color: var(--ag-text-secondary, #d4d4dc);
  border: 1px solid var(--ag-border-card, rgba(255, 255, 255, 0.12));
}

.agy-acc-pill--active {
  border-color: var(--agy-acc-accent-border);
  background: var(--agy-acc-accent-bg-soft);
  color: var(--ag-text-primary, #ececef);
  font-weight: 600;
}

.agy-acc-pill--warn {
  border-color: var(--ag-border-warn, rgba(245, 158, 11, 0.45));
  background: var(--ag-bg-warn, rgba(245, 158, 11, 0.12));
}

.agy-acc-input {
  width: 100%;
  padding: 5px 8px;
  border-radius: 6px;
  border: 1px solid var(--ag-border-card, rgba(255, 255, 255, 0.16));
  background: var(--ag-bg-input, var(--ag-bg-btn, rgba(0, 0, 0, 0.18)));
  color: var(--ag-text-primary, #ececef);
  font-size: 11.5px;
}

.agy-acc-btn {
  padding: 4px 10px;
  border-radius: 7px;
  border: 1px solid var(--ag-border-btn, var(--ag-border-card, rgba(255, 255, 255, 0.14)));
  background: var(--ag-bg-btn, var(--ag-bg-card, rgba(255, 255, 255, 0.05)));
  color: var(--ag-text-primary, #ececef);
  font-size: 11.5px;
  font-weight: 500;
  line-height: 1.35;
  cursor: pointer;
  white-space: nowrap;
}

.agy-acc-btn--compact {
  padding: 3px 8px;
  border-radius: 6px;
  font-size: 11px;
}

.agy-acc-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.agy-acc-btn--primary {
  border-color: var(--agy-acc-accent-border);
  background: var(--agy-acc-accent-bg);
  color: var(--ag-text-primary, #ececef);
  font-weight: 600;
}

.agy-acc-btn--danger {
  border-color: var(--ag-border-danger, rgba(239, 68, 68, 0.55));
  background: var(--ag-bg-danger, rgba(239, 68, 68, 0.14));
  color: var(--ag-text-danger, #fca5a5);
}

.agy-acc-btn--ghost-danger {
  border-color: var(--ag-border-card, rgba(255, 255, 255, 0.08));
  background: transparent;
  color: var(--ag-text-muted, #a1a1aa);
}

.agy-acc-btn--ghost-danger:hover:not(:disabled) {
  border-color: var(--ag-border-danger, rgba(239, 68, 68, 0.45));
  background: var(--ag-bg-danger, rgba(239, 68, 68, 0.10));
  color: var(--ag-text-danger, #fca5a5);
}

.agy-acc-confirm {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 8px 9px;
  border-radius: 7px;
  background: var(--ag-bg-warn, rgba(245, 158, 11, 0.10));
  border: 1px solid var(--ag-border-warn, rgba(245, 158, 11, 0.35));
  color: var(--ag-text-primary, #ececef);
  font-size: 11.5px;
  line-height: 1.4;
}

@media (max-width: 620px) {
  .agy-acc-list,
  .agy-acc-apps-grid {
    grid-template-columns: 1fr;
  }
}
`.trim();

module.exports = {
  ACCOUNTS_STYLES
};
