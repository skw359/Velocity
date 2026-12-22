// Search results can hold one name in several folders and drives, so a selected item is known by all three.
export const selectionKey = (drive, path, name) => `${drive}:${path}/${name}`;
