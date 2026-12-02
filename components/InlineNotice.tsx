'use client';

import { AlertCircle, CheckCircle2, X } from 'lucide-react';

type InlineNoticeProps = {
  message: string;
  tone?: 'error' | 'success';
  onDismiss?: () => void;
};

/** A non-blocking, accessible message placed beside the action it describes. */
export default function InlineNotice({ message, tone = 'error', onDismiss }: InlineNoticeProps) {
  const success = tone === 'success';
  const Icon = success ? CheckCircle2 : AlertCircle;
  return (
    <div role={success ? 'status' : 'alert'} style={{
      display: 'flex', alignItems: 'flex-start', gap: 10,
      background: success ? '#effaf3' : '#fff3ef',
      color: success ? '#16633d' : '#9a3412',
      border: `1px solid ${success ? '#bce8cb' : '#f5cabb'}`,
      borderRadius: 14, padding: '13px 14px', fontSize: 14, lineHeight: 1.5,
      fontWeight: 600, textAlign: 'left', overflowWrap: 'anywhere',
    }}>
      <Icon size={19} aria-hidden="true" style={{ flexShrink: 0, marginTop: 1 }} />
      <span style={{ flex: 1 }}>{message}</span>
      {onDismiss && <button type="button" onClick={onDismiss} aria-label="Dismiss message" style={{
        background: 'transparent', border: 0, padding: 2, color: 'inherit', cursor: 'pointer', display: 'flex',
      }}><X size={17} aria-hidden="true" /></button>}
    </div>
  );
}
