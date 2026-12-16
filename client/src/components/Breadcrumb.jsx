import { useAppContext } from '../context/AppContext';
import { useMoveTarget } from '../hooks/useMoveTarget';

function Crumb({ label, path, onNavigate, onMoveItems }) {
  const { isDropTarget, dropHandlers } = useMoveTarget(path, onMoveItems);
  return (
    <span className={`breadcrumb-item${isDropTarget ? ' drop-target' : ''}`} onClick={() => onNavigate(path)} {...dropHandlers}>
      {label}
    </span>
  );
}

export default function Breadcrumb({ onNavigate, onMoveItems, isSearchMode, searchResultCount, searchQuery, pageTitle }) {
  const { state } = useAppContext();

  // Other pages keep this row; it gives the header its height and divider.
  if (pageTitle) {
    return (
      <div className="navigation-content-header">
        <div className="breadcrumb">
          <span className="breadcrumb-item breadcrumb-current">{pageTitle}</span>
        </div>
      </div>
    );
  }

  if (isSearchMode) {
    const text = searchResultCount > 0
      ? `Found ${searchResultCount} result${searchResultCount === 1 ? '' : 's'} for "${searchQuery}"`
      : searchQuery
        ? `Searching for "${searchQuery}"...`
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
      </div>
    </div>
  );
}
