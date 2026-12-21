/** The only XML accepted is the binary AndroidManifest.xml of a standalone APK. */
export function readManifest(xml: Buffer) {
  const u16 = (p: number) => xml.readUInt16LE(p);
  const u32 = (p: number) => xml.readUInt32LE(p);
  function check(ok: unknown): asserts ok {
    if (!ok) throw Error('APP_INVALID_APK');
  }
  check(u16(0) === 3 && u16(2) === 8 && u32(4) === xml.length);
  const pool = 8;
  check(u16(pool) === 1 && u16(pool + 2) === 28);
  const count = u32(pool + 8);
  const utf8 = !!(u32(pool + 16) & 0x100);
  const base = pool + u32(pool + 20);
  const end = pool + u32(pool + 4);
  check(pool + 28 + 4 * count <= base && base <= end && end <= xml.length);
  const strings = new Map<number, string>();
  let decodedBytes = 0;
  function string(index: number) {
    check(index < count);
    const cached = strings.get(index);
    if (cached !== undefined) return cached;
    let p = base + u32(pool + 28 + 4 * index);
    let length: number;
    if (utf8) {
      p += xml[p] & 128 ? 2 : 1; // UTF-16 length, then encoded byte length
      length = xml[p++];
      if (length & 128) length = ((length & 127) << 8) | xml[p++];
    } else {
      length = u16(p);
      p += 2;
      if (length & 0x8000) {
        length = (length & 0x7fff) * 65536 + u16(p);
        p += 2;
      }
      length *= 2;
    }
    decodedBytes += length;
    check(length <= 65536 && p + length < end && decodedBytes <= 2 * xml.length);
    const value = xml.toString(utf8 ? 'utf8' : 'utf16le', p, p + length);
    strings.set(index, value);
    return value;
  }
  const stack: string[] = [];
  let applicationId = '',
    version = '',
    versionCode = 0,
    application = false,
    debuggable = false;
  let resourceMap: Buffer | undefined;
  const android = 'http://schemas.android.com/apk/res/android';
  for (let p = end; p < xml.length;) {
    const kind = u16(p);
    const next = p + u32(p + 4);
    check(next >= p + 8 && next <= xml.length);
    if (kind === 0x180) {
      check(!resourceMap && !stack.length);
      resourceMap = xml.subarray(p + 8, next);
    }
    if (kind === 0x103) check(stack.pop() === string(u32(p + 20)));
    if (kind === 0x102) {
      const tag = string(u32(p + 20));
      check(u16(p + 2) === 16 && stack.length < 128);
      check(stack.length === 0 ? tag === 'manifest' && !applicationId : tag !== 'manifest');
      if (tag === 'uses-split') throw Error('APP_STANDALONE_REQUIRED');
      if (tag === 'application') {
        check(stack.length === 1 && !application);
        application = true;
      }
      const start = p + 16 + u16(p + 24);
      const attrs = u16(p + 28);
      check(start >= p + 36 && u16(p + 26) === 20 && start + attrs * 20 <= next);
      const seen = new Set<string>();
      for (let i = 0; i < attrs; i++) {
        const a = start + i * 20;
        const ns = u32(a) === 0xffffffff ? '' : string(u32(a));
        const index = u32(a + 4);
        const name = string(index);
        check(ns.length <= 1024 && name.length <= 1024);
        const key = ns + '/' + name;
        check(!seen.has(key));
        seen.add(key);
        const type = xml[a + 15],
          value = u32(a + 16);
        const resourceId = resourceMap && index * 4 < resourceMap.length ? resourceMap.readUInt32LE(index * 4) : 0;
        if (tag === 'manifest') {
          if (name === 'package' && !ns && type === 3) applicationId = string(value);
          if (name === 'versionName' && ns === android && type === 3 && resourceId === 0x0101021c)
            version = string(value);
          if (name === 'versionCode' && ns === android && (type === 16 || type === 17) && resourceId === 0x0101021b)
            versionCode = value;
          if (name === 'versionCodeMajor') check(value === 0);
        }
        if (name === 'debuggable' || resourceId === 0x0101000f) debuggable ||= type !== 18 || !!value;
        if (
          ['split', 'configForSplit', 'requiredSplitTypes'].includes(name) ||
          (['isSplitRequired', 'isFeatureSplit', 'testOnly'].includes(name) && (type !== 18 || value)) ||
          (tag === 'meta-data' &&
            type === 3 &&
            name === 'name' &&
            string(value) === 'com.android.vending.splits.required')
        )
          throw Error('APP_STANDALONE_REQUIRED');
      }
      stack.push(tag);
    }
    p = next;
  }
  check(
    !stack.length && application && applicationId.length <= 255 && /^[A-Za-z]\w*(\.[A-Za-z]\w*)+$/.test(applicationId),
  );
  check(/^[\w-][\w.-]{0,63}$/.test(version) && versionCode > 0 && versionCode <= 2147483647);
  if (debuggable && process.env.ENV_NAME !== 'test') throw Error('APP_DEBUGGABLE');
  return { applicationId, version, versionCode, debuggable };
}
