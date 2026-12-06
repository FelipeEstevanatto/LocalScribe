/**
 * Give FFmpeg a regular seekable file whose bytes live in OPFS. Keep the MEMFS
 * node for POSIX metadata only. Fast-start remuxes can seek and read it back.
 */
export async function openFfmpegDiskOutput(fs, path, handle) {
  if (typeof handle.createSyncAccessHandle !== 'function') return null;
  const access = await handle.createSyncAccessHandle();
  try {
    access.truncate(0);
    fs.writeFile(path, new Uint8Array());
    const { node } = fs.lookupPath(path);
    const originalSetattr = node.node_ops.setattr;
    let failure;
    let scratch = new Uint8Array();
    const io = (operation) => {
      try {
        return operation();
      } catch (error) {
        failure ??= error;
        throw new fs.ErrnoError(29);
      }
    };
    const staging = (length) => {
      if (scratch.length < length) scratch = new Uint8Array(length);
      return scratch.subarray(0, length);
    };
    node.node_ops = {
      ...node.node_ops,
      setattr(entry, attrs) {
        const { size, ...rest } = attrs;
        if (size !== undefined) {
          io(() => access.truncate(size));
          entry.usedBytes = size;
        }
        originalSetattr(entry, rest);
      },
    };
    node.stream_ops = {
      read(_stream, buffer, offset, length, position) {
        const bytes = staging(length);
        const count = io(() => access.read(bytes, { at: position }));
        buffer.set(bytes.subarray(0, count), offset);
        return count;
      },
      write(_stream, buffer, offset, length, position) {
        const bytes = staging(length);
        bytes.set(buffer.subarray(offset, offset + length));
        const count = io(() => access.write(bytes, { at: position }));
        node.usedBytes = Math.max(node.usedBytes, position + count);
        return count;
      },
      llseek(stream, offset, whence) {
        const position = offset + (whence === 1 ? stream.position : whence === 2 ? node.usedBytes : 0);
        if (position < 0) throw new fs.ErrnoError(28);
        return position;
      },
      fsync() {
        io(() => access.flush());
        return 0;
      },
    };
    return {
      finish() {
        if (failure) throw failure;
        access.flush();
        return access.getSize();
      },
      close: () => access.close(),
    };
  } catch (error) {
    access.close();
    throw error;
  }
}
