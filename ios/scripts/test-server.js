// A throwaway Velocity server for VelocityKit's integration tests: its own temporary data
// folder and port, one owner, two users and a stand-in external drive. Never touches real data.
//   node ios/scripts/test-server.js          prints VELOCITY_TEST_SERVER=<address> and stays up
//   node ios/scripts/test-server.js -- cmd   runs cmd with that variable set, then stops

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { isolate, cleanup, startServer, Client, signup, addUser } = require('../../tests/support/harness');

const dataDir = isolate({ VELOCITY_SEARCH_INDEX: 'on' });

async function main() {
  const drives = require('../../server/files/drives');
  const app = require('../../server/app');
  const usb = path.join(dataDir, 'usb');
  fs.mkdirSync(usb);
  fs.writeFileSync(path.join(usb, 'on the drive.txt'), 'external');
  drives.useFixedDrives([{ id: 'usb', label: 'Backup', path: usb, size: 1000, freeSpace: 500 }]);

  const server = await startServer();
  app.startBackgroundWork();
  const owner = new Client(server.base);
  await signup(owner, 'mira', 'password123');
  await addUser(owner, server.base, 'reader', { externalDrives: 'ro' });
  await addUser(owner, server.base, 'outsider', { externalDrives: 'none' });

  const stop = async (code) => {
    await server.close();
    await app.stopBackgroundWork();
    cleanup(dataDir);
    process.exit(code);
  };
  process.on('SIGINT', () => stop(0));
  process.on('SIGTERM', () => stop(0));

  const split = process.argv.indexOf('--');
  if (split === -1) {
    console.log(`VELOCITY_TEST_SERVER=${server.base}`);
    return;
  }
  const [command, ...args] = process.argv.slice(split + 1);
  const child = spawn(command, args, { stdio: 'inherit', env: { ...process.env, VELOCITY_TEST_SERVER: server.base, VELOCITY_REPO: path.join(__dirname, '..', '..') } });
  child.on('error', (e) => { console.error(e.message); stop(1); });
  child.on('exit', (code) => stop(code ?? 1));
}

main().catch((e) => { console.error(e); cleanup(dataDir); process.exit(1); });
