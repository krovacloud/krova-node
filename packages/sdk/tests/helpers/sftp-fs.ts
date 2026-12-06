import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  rmdirSync,
  type Stats,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { isAbsolute, join, normalize } from "node:path";
import ssh2 from "ssh2";

const { utils } = ssh2;
const { STATUS_CODE, flagsToString } = utils.sftp;

type Session = {
  on(event: "sftp", listener: (accept: () => SftpServer) => void): unknown;
};

// The slice of ssh2's server-side SFTP object this helper uses.
interface SftpServer {
  on(event: string, listener: (reqid: number, ...rest: never[]) => void): unknown;
  status(reqid: number, code: number, message?: string): void;
  handle(reqid: number, handle: Buffer): void;
  data(reqid: number, data: Buffer): void;
  name(reqid: number, names: { filename: string; longname: string; attrs: object }[]): void;
  attrs(reqid: number, attrs: object): void;
}

const attrsOf = (s: Stats) => ({
  mode: s.mode,
  uid: s.uid,
  gid: s.gid,
  size: s.size,
  atime: Math.floor(s.atimeMs / 1000),
  mtime: Math.floor(s.mtimeMs / 1000),
});

/**
 * Serve SFTP out of a real directory, the way sshd's sftp-server does: a relative path is
 * resolved against `home`, an absolute one is used as given (so a test can point at a temp
 * directory by its full path). Only what the SDK's file methods use is implemented.
 */
export function serveSftp(session: Session, home: string): void {
  const resolvePath = (p: string) => (isAbsolute(p) ? normalize(p) : normalize(join(home, p)));
  session.on("sftp", (accept) => {
    const sftp = accept();
    const files = new Map<string, number>();
    const dirs = new Map<string, { entries: string[]; path: string; sent: boolean }>();
    let next = 0;
    const fail = (reqid: number, err: unknown) => {
      const code = (err as NodeJS.ErrnoException).code;
      sftp.status(
        reqid,
        // OpenSSH's sftp-server reports ENOTDIR (opendir on a file) as NO_SUCH_FILE too.
        code === "ENOENT" || code === "ENOTDIR"
          ? STATUS_CODE.NO_SUCH_FILE
          : code === "EACCES" || code === "EPERM"
            ? STATUS_CODE.PERMISSION_DENIED
            : STATUS_CODE.FAILURE,
        (err as Error).message,
      );
    };
    const on = <A extends unknown[]>(event: string, fn: (...args: A) => void) =>
      sftp.on(event, fn as never);
    const key = (h: Buffer) => h.toString("hex");
    const newHandle = () => {
      const h = Buffer.alloc(4);
      h.writeUInt32BE(next++);
      return h;
    };

    on("REALPATH", (reqid: number, path: string) => {
      const real = resolvePath(path);
      sftp.name(reqid, [{ filename: real, longname: real, attrs: {} }]);
    });
    on("OPEN", (reqid: number, filename: string, flags: number) => {
      try {
        const fd = openSync(resolvePath(filename), flagsToString(flags) ?? "r", 0o644);
        const h = newHandle();
        files.set(key(h), fd);
        sftp.handle(reqid, h);
      } catch (err) {
        fail(reqid, err);
      }
    });
    on("READ", (reqid: number, handle: Buffer, offset: number, length: number) => {
      const fd = files.get(key(handle));
      if (fd === undefined) return sftp.status(reqid, STATUS_CODE.FAILURE);
      const buf = Buffer.alloc(length);
      try {
        const n = readSync(fd, buf, 0, length, offset);
        if (n === 0) return sftp.status(reqid, STATUS_CODE.EOF);
        sftp.data(reqid, buf.subarray(0, n));
      } catch (err) {
        fail(reqid, err); // reading a directory handle: sshd opens it, then fails the read
      }
    });
    on("WRITE", (reqid: number, handle: Buffer, offset: number, data: Buffer) => {
      const fd = files.get(key(handle));
      if (fd === undefined) return sftp.status(reqid, STATUS_CODE.FAILURE);
      writeSync(fd, data, 0, data.length, offset);
      sftp.status(reqid, STATUS_CODE.OK);
    });
    on("FSTAT", (reqid: number, handle: Buffer) => {
      const fd = files.get(key(handle));
      if (fd === undefined) return sftp.status(reqid, STATUS_CODE.FAILURE);
      sftp.attrs(reqid, attrsOf(fstatSync(fd)));
    });
    on("CLOSE", (reqid: number, handle: Buffer) => {
      const k = key(handle);
      const fd = files.get(k);
      const isDirectory = fd !== undefined && fstatSync(fd).isDirectory();
      if (fd !== undefined) closeSync(fd);
      files.delete(k);
      dirs.delete(k);
      // A file handle that is really a directory is closed without an answer: that is the window
      // in which the client's read stream reports "No response from server" as a second error.
      if (!isDirectory) sftp.status(reqid, STATUS_CODE.OK);
    });
    on("OPENDIR", (reqid: number, path: string) => {
      try {
        const real = resolvePath(path);
        const entries = readdirSync(real);
        const h = newHandle();
        dirs.set(key(h), { entries, path: real, sent: false });
        sftp.handle(reqid, h);
      } catch (err) {
        fail(reqid, err);
      }
    });
    on("READDIR", (reqid: number, handle: Buffer) => {
      const dir = dirs.get(key(handle));
      if (!dir || dir.sent) return sftp.status(reqid, STATUS_CODE.EOF);
      dir.sent = true;
      sftp.name(
        reqid,
        dir.entries.map((filename) => ({
          filename,
          longname: filename,
          attrs: attrsOf(lstatSync(join(dir.path, filename))),
        })),
      );
    });
    on("STAT", (reqid: number, path: string) => {
      try {
        sftp.attrs(reqid, attrsOf(statSync(resolvePath(path))));
      } catch (err) {
        fail(reqid, err);
      }
    });
    on("LSTAT", (reqid: number, path: string) => {
      try {
        sftp.attrs(reqid, attrsOf(lstatSync(resolvePath(path))));
      } catch (err) {
        fail(reqid, err);
      }
    });
    on("REMOVE", (reqid: number, path: string) => {
      try {
        unlinkSync(resolvePath(path));
        sftp.status(reqid, STATUS_CODE.OK);
      } catch (err) {
        fail(reqid, err);
      }
    });
    on("MKDIR", (reqid: number, path: string) => {
      try {
        mkdirSync(resolvePath(path));
        sftp.status(reqid, STATUS_CODE.OK);
      } catch (err) {
        fail(reqid, err);
      }
    });
    on("RMDIR", (reqid: number, path: string) => {
      try {
        rmdirSync(resolvePath(path));
        sftp.status(reqid, STATUS_CODE.OK);
      } catch (err) {
        fail(reqid, err);
      }
    });
  });
}
