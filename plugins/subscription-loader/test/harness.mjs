// Minimal YesPlayMusic host mock for running this plugin in Node.
import { createHash, createCipheriv } from 'node:crypto';

export function needEnv(name) {
  const value = process.env[name] || '';
  if (!value) {
    console.error(`Set ${name}=... to run this test.`);
    process.exit(1);
  }
  return value;
}

export function installHost({ feed = process.env.FEED || '' } = {}) {
  const store = new Map();
  const files = new Map();
  globalThis.host = {
    platform: process.platform === 'darwin' ? 'darwin' : process.platform === 'win32' ? 'windows' : 'linux',
    arch: process.arch,
    dir: process.cwd(),
    dataDir: process.cwd(),
    pid: process.pid,
    setting: (k) => (k === 'feed' ? feed : ''),
    storage: {
      get: (k) => (store.has(k) ? JSON.parse(JSON.stringify(store.get(k))) : null),
      set: (k, v) => store.set(k, JSON.parse(JSON.stringify(v))),
      remove: (k) => store.delete(k),
    },
    files: {
      write: (name, data) => {
        files.set(name, typeof data === 'string' ? data : Buffer.from(data).toString('utf8'));
        return `file:///${name}`;
      },
      readText: (name) => (files.has(name) ? files.get(name) : null),
      read: (name) => (files.has(name) ? Buffer.from(files.get(name), 'utf8') : null),
      url: (name) => (files.has(name) ? `file:///${name}` : null),
      remove: (name) => files.delete(name),
    },
    crypto: {
      md5: (text) => createHash('md5').update(String(text), 'utf8').digest('hex'),
      aesEcbEncrypt: (key, text) => {
        const c = createCipheriv('aes-128-ecb', Buffer.from(String(key), 'utf8'), null);
        c.setAutoPadding(true);
        return Buffer.concat([c.update(Buffer.from(String(text), 'utf8')), c.final()]).toString('hex');
      },
    },
    language: () => 'zh-CN',
    t: (s) => s,
    log: () => {},
    ui: { toast: () => {}, dialog: async () => true },
  };
  return { store, files };
}
