// The shared RUA build also serves other stations. Only mount on the ze Viewer.
if (location.origin === 'http://127.0.0.1:18993') {
  const endpoint = 'http://127.0.0.1:18998';
  const bar = document.createElement('div');
  bar.id = 'ze-wrist-recorder';
  bar.innerHTML = `
    <style>
      #ze-wrist-recorder {
        display:flex; flex-wrap:wrap; align-items:center; gap:8px 12px;
        padding:10px 12px; border:1px solid var(--border,#d9d6cf);
        border-radius:12px; background:var(--surface,#fff); color:var(--ink,#292826);
        font-size:13px; line-height:1.35; font-variant-numeric:tabular-nums;
      }
      #ze-wrist-recorder button {
        display:inline-flex; align-items:center; justify-content:center; gap:8px;
        padding:8px 12px; border-radius:8px; font:inherit; font-weight:650;
        background:#292826; color:#fff; cursor:pointer; border:0;
      }
      #ze-wrist-recorder button:before {
        content:""; height:10px; width:10px; border-radius:50%; background:#ff695e;
      }
      #ze-wrist-recorder button[aria-pressed="true"] {background:#ac2929}
      #ze-wrist-recorder button[aria-pressed="true"]:before {border-radius:2px;background:#fff}
      #ze-wrist-recorder button:disabled {opacity:.65;cursor:default}
      #ze-wrist-recorder button:focus-visible {outline:2px solid currentColor;outline-offset:3px}
      #ze-wrist-recorder kbd {
        font:inherit; font-size:12px; color:inherit; padding:2px 6px;
        border:1px solid #9996; border-radius:5px; white-space:nowrap;
      }
      #ze-wrist-recorder span {margin-left:auto; overflow-wrap:anywhere}
      #ze-wrist-recorder span[data-live] {color:#ac2929;font-weight:650}
      #ze-wrist-recorder small {width:100%;overflow-wrap:anywhere;font-size:12px}
    </style>
    <button type="button" disabled aria-keyshortcuts="Shift+R">Record wrist</button>
    <kbd>Shift + R</kbd>
    <span role="status">Checking recorder…</span>
    <small hidden></small>`;
  const button = bar.querySelector('button');
  const label = bar.querySelector('span');
  const saved = bar.querySelector('small');
  let state = null;
  let pending = false;
  let version = 0;

  function render() {
    const active = state?.active || state?.manual;
    const live = state?.state === 'recording';
    button.disabled = pending || !state || ['stopped','starting'].includes(state.state)
      || (!active && ['low_disk','retrying'].includes(state.state));
    button.setAttribute('aria-pressed', String(Boolean(active)));
    button.textContent = !active ? 'Record wrist' : state.active ? 'Stop recording' : 'Cancel recording';
    label.toggleAttribute('data-live', live);
    const messages = {
      starting: 'Starting recorder…', stopped: 'Recorder stopped',
      waiting_camera: 'Waiting for wrist camera', waiting_ze: 'Waiting for ze',
      retrying: 'Recorder error · Retrying', low_disk: 'Disk space low',
      ready: state?.paused ? 'Auto paused for this run' : 'Auto ready',
      frame_gap: 'Camera interrupted',
    };
    const time = state?.seconds || 0;
    const clock = [Math.floor(time/60), time%60].map(n => String(n).padStart(2, '0')).join(':');
    const text = live ? (state.manual ? 'REC ' : 'Auto REC ') + clock
      : (state?.manual ? 'Queued · ' : '') + (messages[state?.state] || 'Recorder offline');
    label.textContent = pending ? 'Updating…' : text;
    saved.hidden = !state?.saved || active;
    saved.textContent = saved.hidden ? '' : 'Saved · recordings/ze-wrist/' + state.saved;
  }

  async function update(action = 'status') {
    if (pending) return;
    const request = ++version;
    if (action !== 'status') {
      pending = true;
      render();
    }
    try {
      const response = await fetch(endpoint + '/' + action, {
        method: action === 'status' ? 'GET' : 'POST',
        cache: 'no-store', credentials: 'omit', redirect: 'error',
        signal: AbortSignal.timeout(6000),
      });
      if (!response.ok) throw new Error();
      const result = await response.json();
      if (request === version) state = result;
    } catch {
      if (request === version) state = null;
    } finally {
      if (request === version) {
        pending = false;
        render();
      }
    }
  }

  button.addEventListener('click', () => update(state?.manual || state?.active ? 'stop' : 'start'));
  document.addEventListener('keydown', event => {
    if (!event.shiftKey || event.code !== 'KeyR' || event.altKey || event.metaKey || event.ctrlKey
        || event.defaultPrevented || event.repeat || event.isComposing || !bar.getClientRects().length
        || event.target.isContentEditable || event.target.closest?.('input,textarea,select,[role="textbox"],[role="dialog"]')
        || document.querySelector('dialog[open],[role="dialog"][aria-modal="true"]')) return;
    event.preventDefault();
    button.click();
  });
  function refresh() {
    const cameras = document.querySelector('.workspace-visuals section[aria-labelledby="workspace-cameras"]');
    if (!cameras || cameras.closest('[hidden]')) return;
    if (!bar.isConnected) cameras.before(bar);
    update();
  }
  refresh();
  setInterval(refresh, 650);
}
