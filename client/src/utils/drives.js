// A drive's name, with its letter where it has one: two drives can share a label.
export function driveTitle(drives, id) {
  const drive = drives.find(d => d.id === id);
  if (!drive) return id === 'internal' ? 'Internal Storage' : id;
  return `${drive.label}${drive.letter && !drive.label.includes(drive.letter) ? ` (${drive.letter})` : ''}`;
}
