import { Link } from 'react-router-dom';
import { useStats } from '../context/StatsContext';
import { formatBytes } from '../utils/format';

// Whole numbers, rounded down, except from TB up where that would hide too much
function shortSize(bytes) {
  const [value, unit] = formatBytes(bytes, 2).split(' ');
  const scale = ['TB', 'PB'].includes(unit) ? 10 : 1;
  return [Math.floor(value * scale) / scale, unit];
}

function usageText(used, total) {
  const [usedValue, usedUnit] = shortSize(used);
  const [totalValue, totalUnit] = shortSize(total);
  return `${usedValue}${usedUnit === totalUnit ? '' : ` ${usedUnit}`} / ${totalValue} ${totalUnit}`;
}

export default function StorageWidget() {
  const { state } = useStats();
  const percentage = state.storageTotal > 0 ? (state.storageUsed / state.storageTotal) * 100 : 0;

  return (
    <Link to="/app/disk" className="storage-widget" title="See what takes up space">
      <div className="storage-info">
        <span className="storage-label">Storage</span>
        <span className="storage-text">
          {state.storageTotal > 0
            ? usageText(state.storageUsed, state.storageTotal)
            : 'Loading...'}
        </span>
      </div>
      <div className="storage-bar-container">
        <div className="storage-bar" style={{ width: `${percentage.toFixed(2)}%` }}></div>
      </div>
    </Link>
  );
}
