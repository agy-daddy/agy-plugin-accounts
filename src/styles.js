'use strict';

const ACCOUNTS_STYLES = `
/* agy-plugin-accounts styles (follows host --ag-* theme tokens) */

.agy-acc-root {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 310px;
  max-width: 380px;
  color: var(--ag-text-primary, #ececef);
  font-size: 12px;
  line-height: 1.45;
}

.agy-acc-banner {
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--ag-border-card, rgba(255, 255, 255, 0.12));
  background: var(--ag-bg-card, rgba(255, 255, 255, 0.04));
  font-size: 11.5px;
}

.agy-acc-banner--warn {
  border-color: var(--ag-border-warn, rgba(245, 158, 11, 0.45));
  background: var(--ag-bg-warn, rgba(245, 158, 11, 0.10));
}

.agy-acc-banner--error {
  border-color: var(--ag-border-danger, rgba(239, 68, 68, 0.45));
  background: var(--ag-bg-danger, rgba(239, 68, 68, 0.10));
}

.agy-acc-banner--ok {
  border-color: var(--ag-border-accent, rgba(139, 92, 246, 0.45));
  background: var(--ag-bg-accent, rgba(139, 92, 246, 0.10));
}

.agy-acc-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--ag-bg-card, rgba(255, 255, 255, 0.03));
  border: 1px solid var(--ag-border-card, rgba(255, 255, 255, 0.09));
}

.agy-acc-row-between {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.agy-acc-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--ag-text-primary, #ececef);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.agy-acc-muted {
  font-size: 11px;
  color: var(--ag-text-muted, #a1a1aa);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.agy-acc-empty {
  font-size: 11px;
  color: var(--ag-text-muted, #a1a1aa);
  line-height: 1.5;
  white-space: normal;
}

.agy-acc-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.agy-acc-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 260px;
  overflow-y: auto;
}

.agy-acc-item {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--ag-border-card, rgba(255, 255, 255, 0.08));
  background: var(--ag-bg-card, rgba(255, 255, 255, 0.02));
}

.agy-acc-item--active {
  border-color: var(--ag-border-accent, rgba(139, 92, 246, 0.5));
}

.agy-acc-pill {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 600;
  background: var(--ag-bg-accent, rgba(139, 92, 246, 0.16));
  color: var(--ag-text-primary, #ececef);
}

.agy-acc-input {
  width: 100%;
  box-sizing: border-box;
  padding: 4px 8px;
  border-radius: 6px;
  border: 1px solid var(--ag-border-card, rgba(255, 255, 255, 0.18));
  background: var(--ag-bg-input, rgba(0, 0, 0, 0.18));
  color: var(--ag-text-primary, #ececef);
  font-size: 12px;
}

.agy-acc-btn {
  padding: 4px 9px;
  border-radius: 6px;
  border: 1px solid var(--ag-border-card, rgba(255, 255, 255, 0.14));
  background: var(--ag-bg-card, rgba(255, 255, 255, 0.06));
  color: var(--ag-text-primary, #ececef);
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
}

.agy-acc-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.agy-acc-btn--primary {
  border-color: var(--ag-border-accent, rgba(139, 92, 246, 0.6));
  background: var(--ag-bg-accent, rgba(139, 92, 246, 0.24));
}

.agy-acc-btn--danger {
  border-color: var(--ag-border-danger, rgba(239, 68, 68, 0.55));
  background: var(--ag-bg-danger, rgba(239, 68, 68, 0.18));
}

.agy-acc-confirm {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 6px 8px;
  border-radius: 6px;
  background: var(--ag-bg-warn, rgba(245, 158, 11, 0.10));
  border: 1px solid var(--ag-border-warn, rgba(245, 158, 11, 0.35));
  font-size: 11px;
}
`.trim();

module.exports = {
  ACCOUNTS_STYLES
};
