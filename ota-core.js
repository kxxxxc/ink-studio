/* Ink Studio — .eslfw firmware package parsing and signature checks.
 *
 * Two manifest versions are in the field, and the header's own byte 4 selects the layout:
 *
 *   v1: 116 B header, manifest (signed/digested prefix) = bytes [0, 52), signature at [52, 116)
 *       0   4  "ESLF"
 *       4   1  manifest version (1)
 *       5   1  key id (0 or 1)
 *       6   2  reserved
 *       8   4  image length (little endian)
 *      12   4  image CRC-32 (zlib, little endian)
 *      16   4  sequence (little endian, anti-downgrade)
 *      20  32  SHA-256(image)
 *      52  64  ECDSA P-256 signature over SHA-256(bytes [0, 52)), r||s big endian
 *
 *   v2: 124 B header, manifest = bytes [0, 60), signature at [60, 124)
 *       0..52  identical to v1
 *      52   2  product_id (little endian)
 *      54   1  image type
 *      55   1  reserved
 *      56   4  layout id (little endian)
 *      60  64  ECDSA P-256 signature over SHA-256(bytes [0, 60))
 *
 * The blob META is `object_id[12] || header`, so its length is 128 B for v1 and 136 B for v2.
 * Nothing in this file knows the device model: the caller matches the parsed product/type/layout
 * against the tag's CAPS and lets the tag do the final check before it erases anything.
 *
 * This file has no DOM dependency so it can be loaded by the page and by Node.
 */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.OTA_CORE = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // Both descriptors, selected by the package's own version byte. Adding a version here is the one
  // place a layout change has to be registered.
  const VERSIONS = {
    1: { header: 116, manifest: 52, sig: 52, sigLen: 64, metaLen: 12 + 116 },
    2: { header: 124, manifest: 60, sig: 60, sigLen: 64, metaLen: 12 + 124 },
  };
  // v1 values remain exported because the pre-v2 callers spell the header size that way.
  const HEADER = VERSIONS[1].header;
  const MANIFEST = VERSIONS[1].manifest;
  const META_LEN = { 1: VERSIONS[1].metaLen, 2: VERSIONS[2].metaLen };
  const MIN_IMAGE = 0x1000;       // 4 KiB, the tag's lower bound
  const MAX_IMAGE = 0x2D000;      // 180 KiB，TAG_LAYOUT_KIB=180 的槽上限（旧 128 KiB 槽用 {max: 0x20000} 复核）

  // Products from docs/BLE_BLOB_TRANSFER_PLAN.md §3.2.  This is a description table for the UI and
  // for error text; acceptance is always the tag's decision, never a model branch in the page.
  const PRODUCTS = {
    0x0001: 'TLSR8359 7.5"',
    0x0002: 'TLSR8250 2.13"',
    0x0003: 'TLSR8250 4.2"',
  };

  // The two public halves compiled into firmware/tag-tlsr8359-ble/src/crypto.c.
  // key id 0 = ota_pubkey.h, key id 1 = ota_pubkey1.h.
  const KEY_HEX = {
    0: '93889f46a6599bd1c2e2c272c42e68f5f0c85b58fb92c4d8994494bdbbe73ae0' +
       'ce13fd6335df45acf68ba4116d6391a03f4875e92a8d456ade85525d038cfd4c',
    1: '6358013a8921ea09037dbe4361f774747ea2e6075f9db292d0dd70181346e5bb' +
       '401b9ae874ee550e8e875ab157fec714897d8279205b44f58a83ffef01f3855e',
  };

  function hexToBytes(hex) {
    if (hex.length % 2) throw new Error('十六进制长度不是偶数');
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return out;
  }

  const KEYS = {};
  for (const [id, hex] of Object.entries(KEY_HEX)) KEYS[id] = hexToBytes(hex);

  function toBytes(value) {
    if (value instanceof Uint8Array) return value;
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    throw new Error('固件包必须是 Uint8Array / ArrayBuffer');
  }

  function bytesEqual(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  function hex(bytes) {
    let out = '';
    for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
    return out;
  }

  function crc32(bytes) {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      crc ^= bytes[i];
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  // The header descriptor for a manifest version, or null. Exposed so the page can print what it
  // would accept instead of guessing a header length.
  function describeVersion(ver) {
    const desc = VERSIONS[ver];
    if (!desc) return null;
    return { ver, header: desc.header, manifest: desc.manifest, sig: desc.sig, metaLen: desc.metaLen };
  }

  function parsePackage(value, options = {}) {
    const max = options.max || MAX_IMAGE;
    const buf = toBytes(value);
    if (buf.length < 5) {
      throw new Error('文件太小，不是 .eslfw 固件包（至少 ' + (HEADER + MIN_IMAGE) + ' B）');
    }
    if (String.fromCharCode(buf[0], buf[1], buf[2], buf[3]) !== 'ESLF') {
      throw new Error('magic 不是 ESLF：这不是签名过的固件包');
    }
    // The version byte is the file's own declaration, so an unknown layout is refused before any
    // length or signature field is trusted. Never fall back to v1 for an unknown value.
    const ver = buf[4];
    const desc = VERSIONS[ver];
    if (!desc) throw new Error('不支持的固件包版本 ' + ver);
    if (buf.length < desc.header + MIN_IMAGE) {
      throw new Error('文件太小，不是 v' + ver + ' .eslfw 固件包（至少 ' + (desc.header + MIN_IMAGE) + ' B）');
    }
    const view = new DataView(buf.buffer, buf.byteOffset, desc.header);
    const keyId = buf[5];
    const len = view.getUint32(8, true);
    const crc = view.getUint32(12, true);
    const seq = view.getUint32(16, true);
    if (keyId > 1) throw new Error('未知的 OTA 密钥编号 ' + keyId);
    if (len < MIN_IMAGE || len > max) {
      throw new Error('镜像长度 ' + len + ' B 超出 4 KiB–' + max + ' B');
    }
    if (buf.length < desc.header + len) {
      throw new Error('包长度不符：声明 ' + len + ' B，头部加镜像应为 ' + (desc.header + len) +
        ' B，实际 ' + buf.length + ' B');
    }
    const image = buf.subarray(desc.header, desc.header + len);
    const resource = buf.subarray(desc.header + len);
    // v2 adds the signed target tuple at 52..60. v1 has no such fields; keep them null so callers
    // can tell "the package does not say" from "the package says 0" (0 is reserved/illegal anyway).
    const product = ver >= 2 ? view.getUint16(52, true) : null;
    const imageType = ver >= 2 ? buf[54] : null;
    const layout = ver >= 2 ? view.getUint32(56, true) : null;
    let resourceVersion = 0;
    if (resource.length) {
      if (resource.length < 40 || resource.length > 0x1e000 || len % 256 ||
          String.fromCharCode(...resource.subarray(0, 4)) !== 'RPK1' ||
          String.fromCharCode(...image.subarray(len - 40, len - 36)) !== 'RDEP') {
        throw new Error('包长度不符或附带的 RPK1 格式无效');
      }
      const rpk = new DataView(resource.buffer, resource.byteOffset, resource.length);
      const dep = new DataView(image.buffer, image.byteOffset + len - 40, 40);
      resourceVersion = rpk.getUint32(8);
      const count = rpk.getUint16(14);
      const indexEnd = 40 + 24 * count;
      if (!resourceVersion || dep.getUint32(4, true) !== resourceVersion ||
          rpk.getUint16(4) !== 1 || rpk.getUint16(6) !== 40 || rpk.getUint16(12) !== 6 ||
          !count || count > 64 || indexEnd >= resource.length || rpk.getUint32(16) !== 40 ||
          rpk.getUint32(20) !== resource.length || rpk.getUint32(32) !== 1 ||
          rpk.getUint32(36) !== crc32(resource.subarray(0, 36)) ||
          rpk.getUint32(24) !== crc32(resource.subarray(40, indexEnd)) ||
          rpk.getUint32(28) !== crc32(resource.subarray(indexEnd))) {
        throw new Error('附带的 RPK1 版本或校验不符');
      }
    }
    const body = buf.subarray(desc.header);
    return {
      ver, keyId, len, crc, seq,
      headerLen: desc.header,
      metaLen: desc.metaLen,
      product, imageType, layout,
      productName: product != null ? (PRODUCTS[product] || ('product 0x' + product.toString(16))) : null,
      sha: buf.subarray(20, 52),
      sig: buf.subarray(desc.sig, desc.header),
      manifest: buf.subarray(0, desc.manifest),
      image, resource, resourceVersion, body,
      bodyCrc: resource.length ? crc32(body) : crc,
      header: buf.subarray(0, desc.header),
      total: buf.length,
    };
  }

  async function verifyPackage(pkg, options = {}) {
    const subtle = options.subtle || (globalThis.crypto && globalThis.crypto.subtle);
    if (!subtle) throw new Error('当前浏览器不支持 WebCrypto，无法校验签名');
    const image = pkg.image;
    const actualCrc = crc32(image);
    const digest = new Uint8Array(await subtle.digest('SHA-256', image));
    const crcOk = actualCrc === pkg.crc;
    const shaOk = bytesEqual(digest, pkg.sha);
    if (pkg.resource?.length) {
      const resourceSha = new Uint8Array(await subtle.digest('SHA-256', pkg.resource));
      if (!bytesEqual(resourceSha, image.subarray(image.length - 32))) {
        throw new Error('RPK1 与签名镜像中的 SHA-256 不匹配');
      }
    }
    const keyBytes = (options.keys && options.keys[pkg.keyId]) || KEYS[pkg.keyId];
    let sigOk = false;
    if (keyBytes) {
      // WebCrypto's ECDSA "raw" key is the uncompressed point 04 || X || Y,
      // while the firmware headers store X || Y (64 B).
      const point = new Uint8Array(1 + keyBytes.length);
      point[0] = 0x04;
      point.set(keyBytes, 1);
      const key = await subtle.importKey(
        'raw', point, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
      // WebCrypto's ECDSA verify hashes `manifest` with SHA-256 and expects r||s,
      // exactly the construction fw_sign.py writes. `manifest` is 52 B for v1 and 60 B for v2,
      // so the same call covers both versions.
      sigOk = await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, pkg.sig, pkg.manifest);
    }
    return {
      crc: actualCrc,
      sha: digest,
      crcOk,
      shaOk,
      sigOk,
      ok: crcOk && shaOk && sigOk,
    };
  }

  return {
    HEADER, MANIFEST, META_LEN, VERSIONS, PRODUCTS, MIN_IMAGE, MAX_IMAGE,
    KEYS, describeVersion, parsePackage, verifyPackage, crc32, hex, hexToBytes, bytesEqual,
  };
});