import { Link } from 'react-router-dom';
import DriveSelector from './DriveSelector';
import SearchBar from './SearchBar';
import SortMenu from './SortMenu';
import TypeFilter from './TypeFilter';
import ViewToggle from './ViewToggle';
import StorageWidget from './StorageWidget';
import NetworkWidget from './NetworkWidget';

export default function NavBar({ searchInputRef, searchPlaceholder, onSearch, onType, onSearchFocus, onSwitchDrive, otherPage = false, settingsPage = false }) {
  return (
    <div className="nav-bar">
      {settingsPage && (
        <Link to="/app" className="sort-button back-to-files">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="m12 19-7-7 7-7M5 12h14" />
          </svg>
          Back to files
        </Link>
      )}
      {/* Retain the uncontrolled search input and file controls between pages. */}
      <div className="nav-left-content" hidden={otherPage}>
        <DriveSelector onSwitchDrive={onSwitchDrive} />
        <SearchBar searchInputRef={searchInputRef} placeholder={searchPlaceholder} onSearch={onSearch} onType={onType} onFocus={onSearchFocus} />
        <SortMenu />
        <TypeFilter />
        <ViewToggle />
      </div>
      {!settingsPage && (
        <div className="nav-right-content">
          <StorageWidget />
          <NetworkWidget />
        </div>
      )}
    </div>
  );
}
