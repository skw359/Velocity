// onType gets the text on every change, onSearch when Enter asks for it now.
export default function SearchBar({ searchInputRef, placeholder, onSearch, onType, onFocus }) {
  return (
    <div className="search-container">
      <svg className="search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="11" cy="11" r="8"></circle>
        <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
      </svg>
      <input
        type="search"
        id="search-input"
        ref={searchInputRef}
        placeholder={placeholder}
        onFocus={onFocus}
        autoComplete="off"
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) onSearch(e.target.value.trim());
        }}
        onInput={(e) => {
          // Half-composed characters (Japanese, Chinese, accents) aren't what is meant yet.
          if (!e.nativeEvent.isComposing) onType(e.target.value.trim());
        }}
        onCompositionEnd={(e) => onType(e.target.value.trim())}
      />
    </div>
  );
}
