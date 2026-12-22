import { Link } from 'react-router-dom';
import { useAppContext } from '../context/AppContext';
import { useMoveTarget } from '../hooks/useMoveTarget';
import { useQuickAccess } from '../context/QuickAccessContext';
import { PIN_ICON } from './icons';

function Crumb({ label, path, onNavigate, onMoveItems }) {
  const { isDropTarget, dropHandlers } = useMoveTarget(path, onMoveItems);
  return (
    <span className={`breadcrumb-item${isDropTarget ? ' drop-target' : ''}`} onClick={() => onNavigate(path)} {...dropHandlers}>
      {label}
    </span>
  );
}

function PinButton({ pinned, onClick }) {
  const label = pinned ? 'Unpin this folder' : 'Pin this folder';
  return (
    <button type="button" className={`breadcrumb-pin${pinned ? ' pinned' : ''}`} title={label} aria-label={label} aria-pressed={pinned} onClick={onClick}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {PIN_ICON}
      </svg>
    </button>
  );
}

export default function Breadcrumb({ onNavigate, onMoveItems, isSearchMode, searching, searchResultCount, searchQuery, pageTitle, parentPage }) {
  const { state } = useAppContext();
  const { isPinned, togglePin } = useQuickAccess();

  // Other pages keep this row; it gives the header its height and divider.
  if (pageTitle) {
    return (
      <div className="navigation-content-header">
        <div className="breadcrumb">
          {parentPage && (
            <>
              <Link to={parentPage.to} className="breadcrumb-item">{parentPage.title}</Link>
              <span className="breadcrumb-separator">/</span>
            </>
          )}
          <span className="breadcrumb-item breadcrumb-current">{pageTitle}</span>
        </div>
      </div>
    );
  }

  if (isSearchMode) {
    const text = searchResultCount > 0
      ? `Found ${searchResultCount} result${searchResultCount === 1 ? '' : 's'} for "${searchQuery}"`
      : searchQuery
        ? (searching ? `Searching for "${searchQuery}"...` : `No results for "${searchQuery}"`)
        : '';
    return (
      <div className="navigation-content-header">
        <div className="breadcrumb">
          <span className="breadcrumb-item" style={{ cursor: 'default', color: 'rgba(255, 255, 255, 0.8)' }}>{text}</span>
        </div>
      </div>
    );
  }

  const drive = state.availableDrives.find(d => d.id === state.currentDrive);
  const rootName = state.currentDrive === 'internal' ? 'content' : (drive?.label || state.currentDrive);
  const pathParts = state.currentPath.split('/').filter(p => p);

  const items = [{ label: rootName, path: '/' }];
  let builtPath = '';
  pathParts.forEach(part => {
    builtPath += '/' + part;
    items.push({ label: part, path: builtPath });
  });

  return (
    <div className="navigation-content-header">
      <div className={`breadcrumb${state.dragItems ? ' dragging' : ''}`}>
        {items.map((item, i) => (
          <span key={item.path}>
            {i > 0 && <span className="breadcrumb-separator">/</span>}
            <Crumb label={item.label} path={item.path} onNavigate={onNavigate} onMoveItems={onMoveItems} />
          </span>
        ))}
        <PinButton
          pinned={isPinned(state.currentDrive, state.currentPath)}
          onClick={() => togglePin(state.currentDrive, state.currentPath)}
        />
      </div>
    </div>
  );
}
