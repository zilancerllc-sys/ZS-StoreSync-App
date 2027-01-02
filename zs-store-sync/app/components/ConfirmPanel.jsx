/* eslint-disable react/prop-types */
import { useEffect, useRef } from "react";
import { AlertTriangle } from "lucide-react";
import { useT } from "../i18n";

// Asks before something that can't simply be taken back. Inline, in the app's
// own style: a browser confirm() is blocked in the embedded admin. The safe
// choice comes first and has the focus; Escape means the same.
const CSS = `
.zs-cf{background:#fff8ec;border:1px solid #e7c98f;border-radius:12px;padding:16px 18px;margin:12px 0;color:#4a3208;font-size:13.5px;line-height:1.55;text-align:left;}
.zs-cf-t{display:flex;gap:8px;align-items:flex-start;font-size:14.5px;font-weight:700;margin:0 0 6px;color:#3a3128;}
.zs-cf-t svg{flex-shrink:0;margin-top:3px;color:#8a5a00;}
.zs-cf p{margin:0 0 8px;overflow-wrap:anywhere;}
.zs-cf ul{margin:0 0 8px;padding-left:20px;}
.zs-cf li{margin-bottom:3px;}
.zs-cf-err{color:#9a3412;font-weight:600;}
.zs-cf-a{display:flex;gap:10px;flex-wrap:wrap;margin-top:12px;}
.zs-cf-a button{font-family:inherit;font-size:13.5px;font-weight:600;border-radius:10px;padding:10px 16px;cursor:pointer;line-height:1.3;}
.zs-cf-a button:disabled{opacity:.6;cursor:default;}
.zs-cf-no{background:#fff;color:#3a3128;border:1px solid #b9ab99;}
.zs-cf-yes{background:#9a3412;color:#fff;border:1px solid #9a3412;}
`;

export default function ConfirmPanel({ title, children, cancel, confirm, busy, error, onCancel, onConfirm }) {
  const t = useT();
  const safe = useRef(null);
  const box = useRef(null);
  const yes = useRef(null);
  // The buttons are disabled while it works, which drops the focus; after an
  // error it goes back to the button that was pressed.
  const wasBusy = useRef(false);
  useEffect(() => {
    if (wasBusy.current && !busy && error) yes.current?.focus({ preventScroll: true });
    wasBusy.current = !!busy;
  }, [busy, error]);
  useEffect(() => {
    safe.current?.focus({ preventScroll: true });
    box.current?.scrollIntoView?.({ block: "nearest" });
  }, []);
  return (
    // Escape is an extra way to the Cancel button, which is focused.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <div
      ref={box}
      className="zs-cf"
      role="group"
      aria-label={typeof title === "string" ? title : undefined}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !busy) onCancel();
      }}
    >
      <style>{CSS}</style>
      <div className="zs-cf-t"><AlertTriangle size={16} /> <span>{title}</span></div>
      {children}
      {error && <p className="zs-cf-err" role="alert">{t(error)}</p>}
      <div className="zs-cf-a">
        <button type="button" ref={safe} className="zs-cf-no" disabled={busy} onClick={onCancel}>{cancel || t("Cancel")}</button>
        <button type="button" ref={yes} className="zs-cf-yes" disabled={busy} onClick={onConfirm}>{confirm}</button>
      </div>
    </div>
  );
}
