import { useState, useEffect } from 'react';
import { apiGetBandwidth } from '../api/fetch';
import { formatBytes } from '../utils/format';

const POLL_MS = 2000;

export default function DataUsage({ active }) {
  const [totals, setTotals] = useState(null); // null until the first load
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    const load = async () => {
      try {
        const data = await apiGetBandwidth();
        if (cancelled) return;
        setTotals(data);
        setFailed(false);
      } catch {
        if (!cancelled) setFailed(true);
      }
    };
    load();
    const interval = setInterval(load, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [active]);

  // A failed refresh keeps the last totals on screen.
  const show = (bytes) => (totals ? formatBytes(bytes) : failed ? 'Unavailable' : 'Loading…');

  return (
    <div className="settings-row">
      <div className="settings-row-info">
        <span className="settings-label">Lifetime data usage</span>
        <span className="settings-description">Everything uploaded to and downloaded from this server, by all accounts and shared links.</span>
      </div>
      <dl className="data-usage">
        <dt>Uploads</dt>
        <dd>{show(totals?.uploaded)}</dd>
        <dt>Downloads</dt>
        <dd>{show(totals?.downloaded)}</dd>
      </dl>
    </div>
  );
}
