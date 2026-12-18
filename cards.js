/* Ink Studio — on-device cards over the shared BLE transport. */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const ble = window.INK_BLE;
  // The gateway serves this page together with the 高级设置 tab; the standalone studio has neither
  // that tab nor /api/card/cfg. Detect the shell statically (tabs.js loads after this file).
  const gatewayUI = !!document.getElementById('pageAdvanced') || document.body.classList.contains('studio-five');
  const CONFIG_HEAD = { 'X-Prism-Config': '1' };
  /* An image without CAPS (docs/DEVICE_CAPS_PLAN.md §9 `legacy-8359`): the CT_MODE_* order the page
   * was built around. It is a FALLBACK now, used only when the tag did not answer 0x2A. A device
   * that reports CAPS gets its cards from `caps.cards` and never sees this table. */
  const LEGACY_MODES = ['', '月历', '日历 + 天气', '五天天气', '倒计时', '每日一言', '时间', '月相'];
  // CAPS/1 for the selected tag (§6): cards/ids/fields/ops all come from the device.
  let capsHandle = null;
  let capsAddr = '';
  const settingsIds = ['cardMode', 'cardWeek', 'cardLat', 'cardLon', 'cardCity',
    'cardCdTitle', 'cardCdDate', 'cardCdBody', 'cardQuoteRows', 'cardQuoteFixedRows',
    'cardQuoteKind', 'cardQuoteFont16'];
  const settingsKey = 'ink-studio-cards';
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  /* CAPS 的 family —— 8250 报 quote-asset（固定文案，先推资产包再 0x32 显示）；
   * 8359 报 quote 是随机一言，走原来的 0x51/0x52/0x53 路径，一行都不改。页面按 family 分流。 */
  const ASSET_QUOTE_FAMILY = 'quote-asset';
  const weatherNames = ['晴', '多云', '阴', '小雨', '中雨', '大雨', '雷阵雨', '小雪',
    '中雪', '大雪', '雨夹雪', '雾', '霾', '沙尘', '大风', '未知'];
  const weatherCodes = {0:0, 1:0, 2:1, 3:2, 45:11, 48:11, 51:3, 53:3, 55:4,
    56:10, 57:10, 61:3, 63:4, 65:5, 66:10, 67:10, 71:7, 73:8, 75:9, 77:8,
    80:3, 81:4, 82:5, 85:8, 86:9, 95:6, 96:6, 99:6};
  const beaufort = [1, 5, 11, 19, 28, 38, 49, 61, 74, 88, 102, 117];
  const demoQuotes = [
    '不积跬步，无以至千里；不积小流，无以成江海。 | 《荀子·劝学》',
    '路漫漫其修远兮，吾将上下而求索。 | 屈原《离骚》',
    '海内存知己，天涯若比邻。 | 王勃',
    '问渠那得清如许？为有源头活水来。 | 朱熹',
    '纸上得来终觉浅，绝知此事要躬行。 | 陆游',
    '山重水复疑无路，柳暗花明又一村。 | 陆游',
    '长风破浪会有时，直挂云帆济沧海。 | 李白',
  ];
  const pad = (v) => String(v).padStart(2, '0');
  const dateKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  // 本地日期对应的 1970-01-01 起天数，与固件 card_today() 同一口径；一言包用它作首日，按日顺序轮播。
  const civilDay = (d = new Date()) => Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000);
  const le16 = (v) => [v & 255, (v >>> 8) & 255];
  const cardMode = () => Number($('cardMode').value);
  const legacyWeatherMode = (mode) => mode === 2 || mode === 3;
  // CAPS 里的卡：8250 0.8.3 起一言也在 cards[]（family quote-asset），老固件的 assetCards[] 仍兼容。
  // 两者都进版式下拉，但 family 决定推送走 objPush kind 3 还是常规路径。
  function allCards() {
    return capsHandle ? capsHandle.cards.concat(capsHandle.assetCards || []) : [];
  }
  // The card the device says this id is (CAPS), or null on a legacy image.
  function currentCard() {
    if (!capsHandle) return null;
    const id = cardMode();
    return allCards().find((card) => card.id === id) || null;
  }
  function currentFields() {
    const card = currentCard();
    if (card) return card.fields;
    const mode = cardMode();       // legacy image: the old per-mode form rules
    if (mode <= 2) return ['ym'];
    if (mode === 4) return ['title', 'body', 'date'];
    if (mode === 5) return ['quote'];
    return [];
  }
  const code = (v) => weatherCodes[v] ?? 15;
  const bounded = (v, lo, hi) => Math.min(hi, Math.max(lo, Math.round(Number.isFinite(v) ? v : 0)));
  const temp = (v) => bounded(v, -128, 127) & 255;
  const percent = (v) => bounded(v, 0, 100);
  const compass = (v) => Number.isFinite(v) ? (Math.round(v / 45) + 8) % 8 : 255;
  const wind = (v) => Number.isFinite(v) ? beaufort.filter((limit) => v >= limit).length : 0;
  const holidayCache = new Map();
  let link, loading = false, results = [];
  let forecast = null;
  let cfgLoaded = false, cfgBusy = null, applyingCfg = false, locationDirty = false, saveTimer = 0;

  function status(message, kind = '') {
    const node = $('cardStatus');
    node.textContent = message;
    node.hidden = !message;
    node.className = 'ble-status' + (kind ? ' ' + kind : '');
  }

  /* The old "is this the 8250?" probe, kept only inside the legacy path (docs/DEVICE_CAPS_PLAN.md
   * §9 `legacy-8250`: no CAPS, no 0x17, so the cached geometry is all the page knows). A CAPS device
   * never reaches it - its card, form and command bytes all come from the document. */
  function legacy8250Panel() {
    return !capsHandle && link?.panel?.blobImage === true;
  }

  function legacyPanelSupported() {
    const panel = link?.panel;
    if (legacy8250Panel()) return true;
    return panel?.w === 800 && panel.h === 480 && panel.mode === 'bwr';
  }

  /* 规格只有连着才读得到：没连过这台价签时 panel 为空，未知不等于不支持。原来这里要求
   * link.connected，而连接只在点按钮时才发生 —— “推送卡片”于是永远是灰的。现在把核对放
   * 到会话里（pushCard 开头），按钮只要求“选了价签”。缓存到的规格不符才提前禁用。 */
  function wrongPanel() {
    if (capsHandle) return false;   // the device said what it can show; nothing to guess
    const panel = link?.panel;
    // Older gateway pages cached the geometry without the Blob capability.
    const oldCache = gatewayUI && !link?.connected && panel?.w === 400 && panel.h === 300 && panel.mode === 'bwr';
    return !!panel && !oldCache && !legacyPanelSupported();
  }
  function panelLabel(spec) {
    const name = window.INK_PANELS?.modes?.[spec.mode]?.label || spec.mode;
    return spec.w + ' × ' + spec.h + ' ' + name;
  }

  function updateControls() {
    if (!link) return;
    const blocked = link.busy || loading;
    const hasDevice = !!link.hasDevice;
    const wrong = wrongPanel();
    const calendar8250 = legacy8250Panel();
    const card = currentCard();
    // CAPS: the device decides which cards exist; no CAPS: the old panel-shaped rule.
    // "Not supported yet" is NOT a reason to disable the button before a session: the geometry is
    // only known after connecting, and the check that matters runs inside pushCard(). The one
    // exception is a device that reports no cards at all - there is nothing to push.
    const noCards = !!capsHandle && allCards().length === 0;
    const unsupportedMode = !capsHandle && calendar8250 && cardMode() !== 1;
    const label = link.name || '';
    $('cardFields').disabled = blocked;
    /* 不要求 link.connected：链路只在点按钮的那一刻才建立（传输专用），要求“已连接”就等于
     * 把这两个按钮永久禁用。真要核对的东西（规格、卡型）在会话里查。 */
    $('cardRead').disabled = blocked || !hasDevice || noCards;
    $('cardPush').disabled = blocked || !hasDevice || wrong || unsupportedMode ||
      noCards || !!link.transferPlane;
    $('cardQuoteNext').hidden = !!capsHandle || cardMode() !== 5;
    $('cardQuoteNext').disabled = $('cardPush').disabled;
    $('cardLink').textContent = !hasDevice ? '未连接' : label + (link.connected ? ' · 传输中' : ' · 未连接');
    $('cardLink').classList.toggle('ble-connected', link.connected);
    let hint = link.connected ? '正在传输，链路已建立。'
                              : '点按钮才连价签：传输时建立链路，结束自动断开。';
    if (!hasDevice) hint = '请先在右上角选择价签；空闲时不会连接。';
    else if (wrong) hint = '当前价签不支持此页的本机卡片：' + panelLabel(link.panel) + '。';
    else if (link.transferPlane) hint = '价签正在接收图片，请先完成或中止传图。';
    else if (capsHandle && !allCards().length) {
      hint = '这台设备的 CAPS 里没有卡片或资产能力（' + (capsHandle.role === 'rescue' ? '救援镜像只做固件升级' : '这张镜像不画卡') + '）。';
    } else if (unsupportedMode) hint = '这台 8250 在此页支持月历，请选择「月历」。';
    else if (calendar8250) hint = '同步本机日期后显示当月，周日为每周起始。';
    else if (capsHandle && card) {
      hint = '卡片与输入项来自设备自报：' + card.name + '（id ' + card.id + '，' +
        (card.fields.length ? card.fields.join('/') : '无输入') + '）。';
    }
    $('cardLinkHint').textContent = hint;
  }

  function persist() {
    try {
      localStorage.setItem(settingsKey, JSON.stringify(Object.fromEntries(settingsIds.map((id) => [id, $(id).value]))));
    } catch { /* The form remains usable when storage is disabled. */ }
  }

  function restore() {
    try {
      const saved = JSON.parse(localStorage.getItem(settingsKey));
      for (const id of settingsIds) {
        if (typeof saved?.[id] === 'string') $(id).value = saved[id];
      }
    } catch { /* Use the default form values. */ }
    if (!LEGACY_MODES[cardMode()]) $('cardMode').value = '1';
    if ($('cardWeek').value !== '1') $('cardWeek').value = '0';
  }

  /* The picker is the device's card list when it has CAPS: id + name, nothing else. A device with
   * no cards (a rescue image) shows an empty picker and the push button stays disabled. Without
   * CAPS the legacy table is installed - it is data for the fallback, not a model decision. */
  function applyModeOptions() {
    const select = $('cardMode');
    if (!select) return;
    const wanted = select.value || '1';
    const cards = allCards();
    if (capsHandle && cards.length) {
      select.replaceChildren(...cards.map((card) => new Option(card.name, String(card.id))));
      select.value = cards.some((card) => String(card.id) === wanted) ? wanted : String(cards[0].id);
      select.disabled = false;   // 可以选卡，但只能选设备列出来的那几张
    } else if (capsHandle) {
      // 设备自报"没有卡片"（救援镜像，§4 的 cards 为空）：给一个空选择器和一句说明，不是一张
      // 从别处捡来的表。
      select.replaceChildren();
      select.disabled = true;
    } else {
      select.disabled = false;
      select.replaceChildren(...LEGACY_MODES.slice(1).map((name, i) => new Option(name, String(i + 1))));
      select.value = LEGACY_MODES[Number(wanted)] ? wanted : '1';
    }
    updateForm();
  }

  /* CAPS for the selected tag, shared with the image and OTA tabs through INK_CAPS's own cache.
   * It costs one gateway request per address per page life, and the gateway keeps the document in
   * RAM and on flash, so a tag seen before answers without a BLE session at all. */
  async function syncCaps(state) {
    const addr = state && state.hasDevice ? state.tagKey || '' : '';
    if (!addr) {
      capsAddr = '';
      capsHandle = null;
      applyModeOptions();
      return;
    }
    if (addr === capsAddr) return;
    capsAddr = addr;
    capsHandle = null;
    applyModeOptions();
    const handle = window.INK_CAPS ? await window.INK_CAPS.for(addr).catch(() => null) : null;
    if (addr !== capsAddr) return;
    capsHandle = handle;
    applyModeOptions();
  }

  /* A device can gain or lose a card page, but only by being reflashed: CAPS is a compile-time
   * constant. A reflash does not reload this tab, so the picker has to follow a background read.
   * The selected id is kept when it still exists and the device's first card is used when it does
   * not (applyModeOptions does that), with a line saying what happened instead of the list silently
   * shifting under the user's cursor. */
  function onCaps(event) {
    if (!event || !event.handle || !capsAddr || event.addr !== capsAddr) return;
    const next = event.handle;
    const before = capsHandle;
    if (before && window.INK_CAPS && window.INK_CAPS.sameDoc &&
        window.INK_CAPS.sameDoc(before, next)) return;
    const wanted = $('cardMode') ? $('cardMode').value : '';
    capsHandle = next;
    applyModeOptions();
    updateControls();
    const lost = before && wanted && !next.cards.some((card) => String(card.id) === String(wanted));
    if (lost) {
      const now = next.cards[0];
      status('设备能力已更新：原来选中的卡片 id ' + wanted + ' 不在设备上了，已切到「' +
        (now ? now.name : '无卡片') + '」。', 'warn');
    } else if (before) {
      status('设备能力已更新：' + next.panel.w + ' × ' + next.panel.h + '，' +
        next.cards.length + ' 张卡（' + (next.role === 'rescue' ? '救援镜像' : next.model || '设备自报') + '）。', 'good');
    }
  }

  /* 两个 textarea 共用一个解析器（quotepack.js 的 parseRows），产出 {body, source} 对象。
   * 它必须和 quotepack 的形状一致：之前这里交的是 [正文, 出处] 元组，打包层读 row.body 得到
   * undefined，于是明明填了示例也报「第 1 条正文不能为空」。 */
  function quoteRowsOf(id) {
    const Q = window.QUOTEPACK;
    return Q ? Q.parseRows($(id).value) : [];   // 只有在 index.html 漏了 quotepack.js 时才会为空
  }

  const quoteRows = () => quoteRowsOf('cardQuoteRows');
  const fixedQuoteRows = () => quoteRowsOf('cardQuoteFixedRows');

  /* 固定文案一言只在 CAPS 声明了 quote-asset 时可用（8250）。随机一言照旧走 quote（8359）那套，
   * 两者靠 family 区分，不看机型。下拉里两个 id 都能选，所以这里要按当前卡强制切换到对应面板。 */
  const fixedQuote = () => !!(currentCard() && currentCard().family === ASSET_QUOTE_FAMILY);

  /* 一言字模的尺寸跟着卡面走，不看型号：CAPS 的 panel 是 250x122（2.13"）时用 19 px 正文 / 14 px 标题，
   * 400x300（4.2"）时用 24/16 px。固件按包里的 cell 宽排版，所以两份包共用一套 id（10=正文、11=标题/出处）。
   * 2.13 的 14 px 面不能关：标题「每日一言」就画在它上面，关掉它标题只能退回构建期字库。 */
  function quoteFaces() {
    const panel = capsHandle && capsHandle.panel;
    if (panel && panel.w === 250 && panel.h === 122) return [[19, 19], [14, 14]];
    const faces = [[24, 24]];
    if ($('cardQuoteFont16').checked) faces.push([16, 16]);
    return faces;
  }

  function quoteBudget(rows, font16) {
    const Q = window.QUOTEPACK;
    if (!Q) return null;
    // Firmware R0.4.0 advertises a 64 KiB quote region (kind 4). Without it we fall back to the old whole-pack
    // path (kind 3), which has to fit beside the build-time entries in the 88 KiB pack.
    const quoteCap = capsHandle && capsHandle.limits ? (capsHandle.limits.quote || 0) : 0;
    const useQuote = quoteCap > 0;
    if (!useQuote && !window.QUOTEPACK_BASE_B64) return null;
    try {
      const base = useQuote ? 0 : Q.parse(Uint8Array.from(atob(window.QUOTEPACK_BASE_B64),
        (c) => c.charCodeAt(0))).total;
      const cps = Q.quoteChars(rows);
      const faces = quoteFaces();
      const per = faces.reduce((n, [px]) => n + ((px + 7) >> 3) * px + 2, 0);
      const text = rows.map((r) => r.source ? `${r.body}|${r.source}` : r.body).join('\n');
      // A quote-only pack still carries its 40-byte header and a 24-byte directory row per entry (faces + 12/13).
      const own = useQuote ? Q.HEADER + (2 + faces.length) * Q.ENTRY + 3 : 0;
      const bytes = base + own + per * cps.length
        + encoder.encode(text).length + 1 + encoder.encode('FW=0.8.1\nCARD=quote\nN=0\n').length + 1;
      return { bytes, chars: cps.length, limit: useQuote ? Q.MAX_QUOTE_BYTES : Q.MAX_BYTES };
    } catch { return null; }
  }

  function updateQuoteForm(card) {
    const isFixed = !!(card && card.family === ASSET_QUOTE_FAMILY);
    const rows = isFixed ? fixedQuoteRows() : quoteRows();
    const size = rows.reduce((n, row) => n + 2 + encoder.encode(row.body + row.source).length, 6);
    $('cardQuoteKind').value = isFixed ? 'fixed' : 'random';
    $('cardQuoteKind').disabled = true;   // 能力由 CAPS 决定，用户不改；下拉里选哪个卡就走哪条路
    $('cardQuoteRandom').hidden = isFixed;
    $('cardQuoteFixed').hidden = !isFixed;
    $('cardQuoteKindHint').hidden = false;
    $('cardQuoteKindHint').textContent = isFixed
      ? '这台价签的 CAPS 声明了 quote-asset：文案与字模打成 RPK1（kind 4，落 64 KiB 一言区），随后自动选卡刷屏。'
      : '这台价签走的是随机一言：价签自己轮播已缓存的文案，本页只更新文案数据。';
    $('cardQuoteNote').textContent = isFixed
      ? `${rows.length} 条 · 每条正文 ≤223 B、出处 ≤39 B（容量见下方资产预算）`
      : `已用 ${(size / 1024).toFixed(1)} KB / 16 KB · ${rows.length} 条 · 每条正文 ≤223 B、出处 ≤39 B`;
    if (isFixed) {
      const b = quoteBudget(rows, $('cardQuoteFont16').checked);
      $('cardQuoteAssetNote').textContent = b
        ? `去重 ${b.chars} 字 · 预估资产包 ${(b.bytes / 1024).toFixed(1)} KB / ${(b.limit / 1024).toFixed(0)} KB` +
          `（余 ${((b.limit - b.bytes) / 1024).toFixed(1)} KB）`
        : '资产预算不可用：请确认 quotepack.js / quotepack-base.js 已加载。';
      $('cardQuoteAssetNote').classList.toggle('warn-text', !!b && b.bytes > b.limit);
    }
  }

  function updateForm() {
    const fields = currentFields();
    const card = currentCard();
    const family = card ? card.family : '';
    const mode = cardMode();
    /* 输入项由设备给的 `fields` 决定（§3.3 只定义 title/body/date/ym/quote），额外面板由渲染族
     * 决定（weather/day 需要位置）。没有一个分支认识机型。 */
    const needsPlace = card ? (family === 'weather' || family === 'day') : legacyWeatherMode(mode);
    $('cardWeather').hidden = !needsPlace;
    $('cardCalendar').hidden = !fields.includes('ym');
    $('cardCountdown').hidden = !(fields.includes('title') || fields.includes('body') || fields.includes('date'));
    $('cardQuotes').hidden = !fields.includes('quote');
    $('cardTextHint').hidden = !fields.includes('title') && !fields.includes('body');
    $('cardClockHint').hidden = card ? family !== 'clock' : mode !== 6;
    $('cardMoonHint').hidden = card ? family !== 'moon' : mode !== 7;
    if (fields.includes('date')) {
      const target = $('cardCdDate').valueAsNumber;
      const today = Date.parse(dateKey(new Date()));
      const days = Number.isFinite(target) ? `距目标 ${Math.max(0, Math.round((target - today) / 86400000))} 天 · ` : '';
      const metrics = ['cardCdTitle', 'cardCdBody'].map((id) => encoder.encode($(id).value.trim()).length);
      $('cardCdNote').textContent = `${days}标题 ${metrics[0]}/47 B · 正文 ${metrics[1]}/119 B`;
    }
    if (fields.includes('quote')) updateQuoteForm(card);
    updateControls();
  }

  /* 倒计时表单 -> 共享字段。8250 的 0x31 只收目标日期；8359 的 0x50 还带标题/正文。0.9.33 起 8250 的
   * 标题/正文改走动态字模包（QUOTEPACK.buildCountdown），所以这里的字符串和字节长度两路都要保留。 */
  function countdownFields() {
    const [year, month, day] = $('cardCdDate').value.split('-').map(Number);
    if (!$('cardCdDate').value || !$('cardCdDate').validity.valid) throw new Error('请输入 2000–2099 年内的目标日期');
    const title = $('cardCdTitle').value.trim();
    const body = $('cardCdBody').value.trim();
    const titleBytes = encoder.encode(title);
    const bodyBytes = encoder.encode(body);
    if (!titleBytes.length || titleBytes.length > 47) throw new Error('倒计时标题需要 1–47 字节');
    if (bodyBytes.length > 119) throw new Error('倒计时正文最多 119 字节');
    return { year, month, day, title, body, titleBytes, bodyBytes };
  }

  function countdownPacket() {
    const f = countdownFields();
    return [0x50, ...le16(f.year), f.month, f.day, f.titleBytes.length, ...f.titleBytes,
      f.bodyBytes.length, ...f.bodyBytes];
  }

  function quoteBlob(rows) {
    if (rows.length < 1 || rows.length > 255) throw new Error('请输入 1–255 条一言');
    const bytes = [...encoder.encode('QT01'), rows.length, 0];
    for (const [index, { body, source }] of rows.entries()) {
      const b = encoder.encode(body), s = encoder.encode(source);
      if (b.length < 1 || b.length > 223 || s.length > 39) {
        throw new Error(`第 ${index + 1} 条的一言正文需要 1–223 字节，出处最多 39 字节`);
      }
      bytes.push(b.length, ...b, s.length, ...s);
    }
    if (bytes.length > 16384) throw new Error('一言整包最多 16384 字节');
    return Uint8Array.from(bytes);
  }

  async function getJson(url, signal = AbortSignal.timeout(8000)) {
    /* no-store: the weather fetch is the one response a stale HTTP-cache entry must never win.
     * It was served from the browser cache across the midnight boundary, so weatherPacket()
     * saw yesterday's `current.time` and threw "天气日期与本机日期不一致" - the push never
     * reached the tag and the panel stayed on the previous day no matter how often it was
     * pressed. The 5 min in-memory `forecast` cache above is the only reuse we want. */
    const r = await fetch(url, { signal, cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }

  async function inputTask(action, output) {
    if (loading || (link && link.busy)) return;
    loading = true;
    updateControls();
    try { await action(); }
    catch (error) { $(output).textContent = error.message; }
    finally { loading = false; updateControls(); }
  }

  function location() {
    const lat = $('cardLat').valueAsNumber, lon = $('cardLon').valueAsNumber;
    if (!Number.isFinite(lat) || Math.abs(lat) > 90 || !Number.isFinite(lon) || Math.abs(lon) > 180) {
      throw new Error('请先选择城市，或在自定义坐标中填写有效的经纬度');
    }
    return { lat, lon, city: $('cardCity').value.trim() };
  }

  // 高级设置（/api/card/cfg）是网关上唯一的天气位置。卡片页首次打开就从那里取值，
  // 本页改城市/坐标则写回去，两个页签永远看到同一份配置；非网关版照旧只用 localStorage。
  function queueGatewaySave() {
    if (!gatewayUI || !cfgLoaded || applyingCfg) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { void saveGatewayLocation(); }, 400);
  }

  async function saveGatewayLocation() {
    if (!gatewayUI || !cfgLoaded || applyingCfg) return;
    let place;
    try { place = location(); } catch { return; }
    const body = new URLSearchParams({
      city: place.city || '北京', lat: String(place.lat), lon: String(place.lon),
    });
    try {
      const r = await fetch('/api/card/cfg', { method: 'POST', headers: CONFIG_HEAD, body });
      let j = {};
      try { j = await r.json(); } catch { /* the gateway always answers JSON */ }
      if (!r.ok || !j.ok) throw new Error((j && (j.error || j.err)) || 'HTTP ' + r.status);
      window.dispatchEvent(new CustomEvent('ink:cardcfg', { detail: { ...j, source: 'cards' } }));
    } catch (error) {
      $('cardWeatherStatus').textContent = '本页位置已改，但没同步到高级设置：' + error.message;
    }
  }

  function applyGatewayCfg(cfg, force = false) {
    if (!cfg || cfg.ok === false) return false;
    const lat = Number(cfg.lat), lon = Number(cfg.lon);
    if (!Number.isFinite(lat) || Math.abs(lat) > 85 || !Number.isFinite(lon) || Math.abs(lon) > 180) return false;
    // 用户正在本页改坐标时，别用一次后台读取覆盖他的输入；改完会写回网关。
    if (locationDirty && !force) return false;
    const city = String(cfg.city || '');
    applyingCfg = true;
    $('cardLat').value = lat.toFixed(4);
    $('cardLon').value = lon.toFixed(4);
    $('cardCity').value = city;
    $('cardCitySearch').value = city;
    applyingCfg = false;
    locationChanged({ save: false });
    const label = shortCity(city);
    $('cardLocation').textContent = `${lat.toFixed(4)}, ${lon.toFixed(4)}` +
      (label ? ' · 屏上显示 ' + label : '') + ' · 来自高级设置';
    $('cardWeatherStatus').textContent = '已采用高级设置的天气位置' + (city ? '：' + city : '');
    return true;
  }

  async function ensureGatewayCfg(force = false) {
    if (!gatewayUI) return false;
    if (!force && cfgLoaded) return true;
    if (cfgBusy) return cfgBusy;
    cfgBusy = (async () => {
      try {
        const r = await fetch('/api/card/cfg', { cache: 'no-store', headers: CONFIG_HEAD });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const j = await r.json();
        if (!j.ok) throw new Error(j.err || 'bad config');
        cfgLoaded = true;
        if (!applyGatewayCfg(j) && locationDirty) queueGatewaySave();
        return true;
      } catch (error) {
        if (!cfgLoaded) $('cardWeatherStatus').textContent = '读取网关天气位置失败：' + error.message;
        return false;
      } finally {
        cfgBusy = null;
      }
    })();
    return cfgBusy;
  }

  function shortCity(city) {
    let label = '';
    for (const character of city) {
      if (encoder.encode(label + character).length > 11) break;
      label += character;
    }
    return label;
  }

  function locationChanged(options = {}) {
    forecast = null;
    $('cardWeatherStatus').textContent = '';
    try {
      const { lat, lon, city } = location();
      const label = shortCity(city);
      $('cardLocation').textContent = `${lat.toFixed(4)}, ${lon.toFixed(4)}${label ? ' · 屏上显示 ' + label : ''}`;
    } catch { $('cardLocation').textContent = '尚未选择天气位置'; }
    persist();
    if (options.save !== false) queueGatewaySave();
  }

  async function searchCities() {
    const name = $('cardCitySearch').value.trim();
    if (name.length < 2) throw new Error('请输入至少两个字符的城市名');
    $('cardWeatherStatus').textContent = '正在查找城市…';
    $('cardLocations').hidden = true;
    const query = new URLSearchParams({ name, language: 'zh', count: 8 });
    const found = await getJson('https://geocoding-api.open-meteo.com/v1/search?' + query);
    results = (found.results || []).filter((r) => Number.isFinite(r.latitude) && Number.isFinite(r.longitude));
    if (!results.length) throw new Error('没有找到城市，可试试全名或填写坐标');
    $('cardLocations').replaceChildren(new Option('选择城市', ''), ...results.map((r, i) =>
      new Option([...new Set([r.name, r.admin1, r.country].filter(Boolean))].join(' · '), String(i))));
    $('cardLocations').hidden = false;
    $('cardWeatherStatus').textContent = '';
  }

  async function fetchWeather(place) {
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    const key = `${place.lat},${place.lon},${timezone},${dateKey(new Date())}`;
    if (forecast?.key === key && Date.now() - forecast.at < 300000) return forecast.data;
    $('cardWeatherStatus').textContent = '正在取天气…';
    const query = new URLSearchParams({
      latitude: place.lat, longitude: place.lon, timezone, forecast_days: 7,
      current: 'temperature_2m,apparent_temperature,relative_humidity_2m,surface_pressure,weather_code,precipitation_probability,wind_speed_10m,wind_direction_10m',
      daily: 'weather_code,temperature_2m_max,temperature_2m_min,sunrise,sunset,precipitation_probability_max,wind_speed_10m_max,wind_direction_10m_dominant',
      hourly: 'temperature_2m,precipitation_probability',
    });
    try {
      const data = await getJson('https://api.open-meteo.com/v1/forecast?' + query);
      const current = data.current;
      if (!Number.isFinite(current?.temperature_2m) || !Array.isArray(data.daily?.time) || !Array.isArray(data.hourly?.time)) {
        throw new Error('天气接口返回的数据不完整');
      }
      forecast = { key, at: Date.now(), data };
      $('cardWeatherStatus').textContent = `${weatherNames[code(current.weather_code)]} · ${Math.round(current.temperature_2m)} ℃ · ${current.time.replace('T', ' ')}`;
      return data;
    } catch (error) {
      $('cardWeatherStatus').textContent = '取天气失败：' + error.message;
      throw new Error($('cardWeatherStatus').textContent, { cause: error });
    }
  }

  function weatherPacket({ daily, current, hourly }, today) {
    const base = daily.time.indexOf(today);
    const days = Math.min(7, daily.time.length - base);
    if (base < 0 || days < 5 || current.time.slice(0, 10) !== today) throw new Error('天气日期与本机日期不一致，请重新取天气');
    const clock = (value) => typeof value === 'string' ? value.slice(11, 16).split(':').map(Number) : [0, 0];
    const packet = [0x43, days];
    for (let i = base; i < base + days; i++) {
      const w = code(daily.weather_code[i]);
      packet.push(w, temp(daily.temperature_2m_max[i]), temp(daily.temperature_2m_min[i]), w,
        percent(daily.precipitation_probability_max[i]), ...clock(daily.sunrise[i]), ...clock(daily.sunset[i]),
        0, compass(daily.wind_direction_10m_dominant[i]), wind(daily.wind_speed_10m_max[i]));
    }
    packet.push(code(current.weather_code), temp(current.temperature_2m), temp(current.apparent_temperature),
      percent(current.relative_humidity_2m), ...le16(bounded(current.surface_pressure, 0, 65535)),
      percent(current.precipitation_probability), compass(current.wind_direction_10m), wind(current.wind_speed_10m));
    for (let hour = 0; hour < 24; hour++) {
      const i = hourly.time.indexOf(`${today}T${pad(hour)}:00`);
      packet.push(temp(hourly.temperature_2m[i] ?? current.temperature_2m), percent(hourly.precipitation_probability[i]));
    }
    /* 0.6.6: an optional second 24 h block for tomorrow. The tag shifts it into the 24 h curve at
     * the midnight roll, so a hand-pushed card keeps its chart until the next push (the
     * auto-sync's 48 h window already did this). Older tags ignore the trailing bytes. */
    const next = new Date(today + 'T12:00:00');
    next.setDate(next.getDate() + 1);
    const tomorrow = dateKey(next);
    for (let hour = 0; hour < 24; hour++) {
      const i = hourly.time.indexOf(`${tomorrow}T${pad(hour)}:00`);
      packet.push(temp(hourly.temperature_2m[i] ?? current.temperature_2m), percent(hourly.precipitation_probability[i]));
    }
    if (packet.length !== 2 + days * 12 + 9 + 96 || packet.some((b) => !Number.isInteger(b) || b < 0 || b > 255)) {
      throw new Error('天气字段格式错误');
    }
    return packet;
  }

  async function holidayRows(year) {
    if (holidayCache.has(year)) return holidayCache.get(year);
    for (const base of ['https://cdn.jsdelivr.net/gh/NateScarlet/holiday-cn@master/',
      'https://raw.githubusercontent.com/NateScarlet/holiday-cn/master/']) {
      try {
        const data = await getJson(`${base}${year}.json`, AbortSignal.timeout(4500));
        if (!Array.isArray(data.days) || !data.days.length || data.days.length > 64) continue;
        const rows = data.days.map(({ date, isOffDay }) => {
          const d = new Date(date + 'T00:00:00Z');
          if (d.getUTCFullYear() !== year || d.toISOString().slice(0, 10) !== date || typeof isOffDay !== 'boolean') {
            throw new Error('调休日历格式错误');
          }
          return [d.getUTCMonth() + 1, d.getUTCDate(), isOffDay ? 1 : 2];
        });
        holidayCache.set(year, rows);
        return rows;
      } catch { /* Try the next public source. */ }
    }
    return null;
  }

  async function fetchQuotes() {
    const quotes = new Map();
    const signal = AbortSignal.timeout(12000);
    for (let i = 0; i < 10 && quotes.size < 7 && !signal.aborted; i++) {
      $('cardQuoteStatus').textContent = `正在取一言（${quotes.size}/7）…`;
      try {
        const quote = await getJson(`https://v1.hitokoto.cn/?c=i&_=${Date.now()}-${i}`, signal);
        const body = String(quote.hitokoto ?? '').trim().replace(/\s+/g, ' ').replaceAll('|', '｜');
        const source = String(quote.from ?? '').trim().replace(/\s+/g, ' ').replaceAll('|', '｜');
        if (body && encoder.encode(body).length <= 223 && encoder.encode(source).length <= 39) quotes.set(body, source);
      } catch {
        if (!quotes.size) throw new Error('一言接口暂不可用，仍可填入示例或手动编辑');
        break;
      }
    }
    if (!quotes.size) throw new Error('一言接口没有返回可用的内容');

    /* 追加到列表末尾，不覆盖已经写好的内容（用户 2026-11-22：「取 7 条一言的时候 append 到最后，
     * 不要删除现有内容」）。同一条正文已经在了就跳过，免得同一句话进包两次。 */
    const existing = quoteRows();
    const have = new Set(existing.map((row) => row.body));
    const sizeOf = (body, source) => 2 + encoder.encode(body + source).length;
    let size = 6 + existing.reduce((n, row) => n + sizeOf(row.body, row.source), 0);
    const appended = [];
    let full = '';
    for (const [body, source] of quotes) {
      if (have.has(body)) continue;
      if (existing.length + appended.length >= 255) { full = '255 条已经是上限'; break; }
      const grow = sizeOf(body, source);
      if (size + grow > 16384) { full = '16 KB 已经装满'; break; }
      size += grow;
      appended.push({ body, source });
    }
    if (!appended.length) {
      $('cardQuoteStatus').textContent = full
        ? `一条也没追加：${full}。`
        : '取到的几条都已经在列表里了，没有追加。';
      updateForm();
      return;
    }
    const merged = existing.concat(appended);
    $('cardQuoteRows').value = merged.map(({ body, source }) => (source ? `${body} | ${source}` : body)).join('\n');
    $('cardQuoteStatus').textContent = `追加了 ${appended.length} 条，现在共 ${merged.length} 条`
      + `（${(size / 1024).toFixed(1)} KB / 16 KB）` + (full ? `；${full}，其余已跳过` : '') + '。';
    updateForm();
    persist();
  }

  async function request(frame, opcode, length, label) {
    try {
      // 12 s, not 5: the 8250 steps a full card refresh from the same main loop that answers 0x33, and a
      // read issued right after a switch can land inside a waveform pass. The gateway also parks a late
      // answer in its note ring; a longer window lets the next poll pick it up instead of timing out.
      const reply = await ble.command(frame, (p) => p[0] === opcode, 12000, label);
      if (reply.length < length) throw new Error('回执长度不符（' + reply.length + ' < ' + length + '）');
      return reply;
    } catch (error) { throw new Error(label + '：' + error.message, { cause: error }); }
  }

  async function setFrame(frame, opcode, length, label) {
    const reply = await request(frame, opcode, length, label);
    if (reply[1] !== 1) throw new Error(label + '被价签拒绝');
    return reply;
  }

  async function readCard(op = 0x46) {
    if (op === 0x33) {
      // 8250 CARD_STATUS: B3 00, then the clock, today/countdown days, busy, asset state and the RSSI cache.
      // There is no card id in it (0x32 select is the only card command), so mode stays 0 and every caller
      // that needs the id uses the CAPS card the user picked.
      const p = await request([op], op | 0x80, 35, '读取卡片状态');
      return {
        mode: 0, weather: 0, rest: 0, flags: 0, busyMs: 0, clock: 1,
        month: p[4], day: p[5], quotes: 0, slot: p[20] ? 1 : 0,
        countdown: 0, fonts: (p[31] & 1) ? 1 : 0,
        preMs: 0, totalMs: 0,
        year: p[2] | (p[3] << 8), hours: p[6], minutes: p[7], seconds: p[8],
        today: p[9] | (p[10] << 8) | (p[11] << 16) | (p[12] << 24),
        cdDay: p[13] | (p[14] << 8) | (p[15] << 16) | (p[16] << 24),
        daysLeft: p[17] | (p[18] << 8),
        busy: p[19], assetReady: p[20], assetVersion: p[21] | (p[22] << 8),
        wxHave: p[32], wxChanges: p[33] | (p[34] << 8),
      };
    }
    // 0.6.x C6: opcode + 17 bytes. The first 13 payload bytes keep the old
    // layout; the last four are pre_ms and total_ms (u16BE each).
    const p = await request([op], op | 0x80, 18, '读取卡片状态');
    return { mode: p[1], weather: p[3], rest: p[4], flags: p[5], busyMs: (p[6] << 8) | p[7],
      clock: p[8] & 1, month: p[9], day: p[10], quotes: p[11], slot: p[12],
      countdown: p[13] & 1, fonts: p[13] & 4,
      preMs: (p[14] << 8) | p[15], totalMs: (p[16] << 8) | p[17] };
  }

  async function request8250(frame, minimum, label) {
    const reply = await ble.command(frame, (p) => p[0] === (frame[0] | 0x80), 5000, label);
    if (reply[1] === 5) throw new Error('价签屏幕正在忙，请稍后再试。');
    if (reply[1] !== 0 || reply.length < minimum) throw new Error(label + '失败，价签回执异常。');
    return reply;
  }

  async function read8250Panel() {
    const p = await request8250([0x0e], 43, '读取屏幕状态');
    return { done: p[8] | (p[9] << 8), faults: p[10] | (p[11] << 8),
      busy: p[21], result: p[22], reason: p[23], idLength: p[30] };
  }

  /* ---- 8250 的一帧是 20–30 s：0x32 只是"收下了" ------------------------------------------
   * 台架实测（2.13"、fw 0.9.14，2026-12-13）：`0x32 02` 回 `B2 00 02` 之后，卡片任务还要跑
   * 28.0 s 才把图刷上玻璃；这一段里任何 `0x32` 都被固件按"面板被占用"回**状态 5**
   * （src/cmd.c do_show()）。固件这样是对的 —— 中途插一帧会毁掉正在画的图 —— 所以"等"是
   * 主机这一侧的责任，状态 5 也不是"这张卡不被支持"：
   *   1) 发之前先等上一帧画完；
   *   2) 回 5 就等它画完再发，别把 5 当成拒绝上报给用户；
   *   3) 收下之后再等这一帧画完，读 0x0E 的 task_result 说出真实结果
   *      （2 已上屏 / 3 失败 / 4 无需重画 / 5 等数据）。
   * 以前这里发完就报"已切换"，于是 28 s 内再点另一张卡必吃状态 5，用户看到的是
   * "XX 被价签拒绝（状态 5）"，而屏幕上那张卡其实还在正常刷。 */
  const CARD_FRAME_BUDGET_MS = 45000;          // 28 s 实测 + 余量；超过它就是真异常，交给用户判断
  const CARD_SEND_TRIES = 3;                   // 状态 5 是"现在不行"，不是"这张卡不行"：等一会儿再试
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // The 8250 CARD_STATUS busy byte is the firmware's card_busy(): queued, composing, pushing and
  // the waveform all read 1, and the card job is stepped from main_loop(), so this answers while
  // the tag is painting instead of blocking.
  async function waitCardIdle(opRead, deadline, label) {
    for (;;) {
      const now = await readCard(opRead);
      if (!now.busy) return now;
      if (Date.now() >= deadline) {
        throw new Error(label + '：价签一直在刷屏，这一帧比预期的 28 秒长了太多；' +
          '先点「读取状态」看面板，稍后再试。');
      }
      status(label + '：价签正在刷屏，等这一帧画完（最多再等 ' +
        Math.max(1, Math.round((deadline - Date.now()) / 1000)) + ' 秒）…', 'warn');
      await delay(700);
    }
  }

  // 0x0E's card-job verdict, the same bytes card8250.py prints. Absent on images whose CAPS do not
  // list 0x0E, and a read failure is not worth failing a push that already reached the glass.
  async function cardFrameVerdict() {
    const listed = (capsHandle && capsHandle.ops && Array.isArray(capsHandle.ops.status))
      ? capsHandle.ops.status : [];
    if (!listed.includes(0x0e)) return null;
    try {
      const p = await request([0x0e], 0x8e, 30, '读取屏幕状态');
      return { result: p[22], reason: p[23] };
    } catch {
      return null;
    }
  }

  function cardShowMessage(name, verdict, extra, isWeather) {
    const tail = extra ? '（' + extra + '）' : '';
    if (!verdict) return name + ' 已切换（设备自报的选卡命令，选卡即刷）' + tail + '。';
    if (verdict.result === 2) return name + ' 已上屏' + tail + '。';
    if (verdict.result === 4) return name + ' 无需重画：玻璃上已经是这张图' + tail + '。';
    if (verdict.result === 5) {
      return name + ' 没有上屏：价签还没有这张卡的数据，屏上保留原画面。' +
        (isWeather
          ? '天气由网关用 LINK/1 补：约 1–2 分钟内到达，价签拿到后会自己整刷（约 25 秒）；'
            + '这期间别让页面占着蓝牙，网关要拿射频去连价签。'
          : '');
    }
    if (verdict.result === 3) {
      return name + ' 刷新失败（面板错误 ' + verdict.reason + '），请看价签屏幕或点「读取状态」。';
    }
    return name + ' 已切换' + tail + '。';
  }

  /* One select-and-show on a 8250: wait out the previous frame, send 0x32 until it is accepted,
   * then wait out this one and report what the tag says happened. Returns the 0x0E verdict or null.
   * A select-only image whose status op is not the 8250's 0x33 has nothing to wait on: it gets the
   * single send the page has always done. The ack itself is immediate in the firmware, but one bench
   * round trip through a parked 500 ms link measured 14 s, so this waits 20 s instead of the 8 s the
   * old line assumed - a late ack must not turn into "the switch failed" while the tag is painting. */
  async function showCard8250(id, label, opLayout = 0x32, opRead = 0x33, extra = []) {
    if (opRead !== 0x33) {
      const ack = await ble.command([opLayout, id, ...extra],
        (packet) => packet[0] === (opLayout | 0x80) && packet.length >= 2, 20000, label);
      if (ack[1]) throw new Error(label + '被价签拒绝（状态 ' + ack[1] + '）');
      return null;
    }
    // 1) The previous frame, if it is still painting. 0x32 during it would answer 5.
    await waitCardIdle(0x33, Date.now() + CARD_FRAME_BUDGET_MS, label);
    // 2) Send. 5 means "not now" (a probe, a test frame, an image session holds the glass), so wait it
    //    out and try again - a bounded number of times, because a tag that keeps saying 5 is a real fault.
    let ack;
    for (let tries = 1; ; tries++) {
      ack = await ble.command([opLayout, id, ...extra],
        (packet) => packet[0] === (opLayout | 0x80) && packet.length >= 2, 20000, label);
      if (!ack[1]) break;
      if (ack[1] !== 5) throw new Error(label + '被价签拒绝（状态 ' + ack[1] + '）');
      if (tries >= CARD_SEND_TRIES) {
        throw new Error(label + '没切过去：价签连续 ' + tries + ' 次回状态 5（屏幕被别的任务占着），' +
          '先点「读取状态」看面板，稍后再试。');
      }
      status(label + '：价签正忙（状态 5），等它把上一帧画完再发…', 'warn');
      await delay(1000);
      await waitCardIdle(0x33, Date.now() + CARD_FRAME_BUDGET_MS, label);
    }
    if (ack[2] !== undefined && ack[2] !== id) {
      throw new Error(label + '切换回执的卡号是 ' + ack[2] + '，不是 ' + id);
    }
    // 3) Accepted is not painted: this frame still has 20-30 s of panel work in front of it.
    status(label + ' 已被受理，正在整刷（约 25 秒）…', 'warn');
    await waitCardIdle(0x33, Date.now() + CARD_FRAME_BUDGET_MS, label);
    return cardFrameVerdict();
  }

  async function pushDynamicCountdown(p, f) {
    const Q = window.QUOTEPACK;
    const core = window.OTA_CORE;
    const fonts = window.INK_FONTS;
    if (!Q || !core || !fonts) throw new Error('缺少 quotepack.js / ota-core.js / fonts.js，无法生成倒计时字模');
    if (!p.textCap) throw new Error('这台设备没有声明 limits.text，不能发送动态倒计时字模');
    if (!Q.buildCountdown || !Q.verifyCountdown) throw new Error('页面缺少倒计时字模打包器（请更新 quotepack.js）');

    const cps = Q.countdownChars(f.title, f.body);
    if (!cps.length) throw new Error('倒计时标题/正文里没有可打包的字符');
    const family = fonts.currentFamily() || 'Microsoft YaHei';
    const bold = typeof fonts.currentBold === 'function' ? fonts.currentBold() : false;
    const raster = fonts.makeRaster(family, 150, bold);
    const faces = [];
    for (const [id, px] of [[Q.ID_CD_FONT24, 24], [Q.ID_CD_FONT16, 16]]) {
      const stride = (px + 7) >> 3;
      const cell = stride * px;
      const { px: chosen, baseline } = raster.choosePx(cps, px, px);
      const glyphs = [];
      for (const cp of cps) {
        const g = raster.packGlyph(cp, chosen, px, px, baseline);
        if (g.bits.length === cell) glyphs.push({ cp, bits: g.bits });
      }
      faces.push({ id, w: px, h: px, glyphs });
    }

    status('正在打包倒计时字模…');
    const built = Q.buildCountdown({
      title: f.title, body: f.body, fw: (capsHandle && capsHandle.fw) || '', faces,
    });
    Q.verifyCountdown(built.body);
    if (built.bytes > p.textCap) {
      throw new Error(`倒计时字模包 ${built.bytes} B 超过价签上限 ${p.textCap} B`);
    }
    const crc = Q.crc32(built.body);
    const pkg = {
      body: built.body, len: built.bytes, crc,
      seq: 1, sha: new Uint8Array(32), sig: new Uint8Array(64), keyId: 0,
    };
    status(`正在推送倒计时动态字模 ${(built.bytes / 1024).toFixed(1)} KB（${built.chars} 字）…`);
    const result = await core.objPush(ble, pkg, {
      kind: 4,
      meta: core.objId(4, built.bytes, crc),
      endPayload: false,
      beginTimeoutMs: 30000,
      abortFirst: true,
      durable: typeof ble.objPushBlock !== 'function' && await core.objFlushSupported(ble),
      stage: (s) => status(`倒计时字模推送：${s}…`),
      progress: (got, total) => {
        if (got !== total) status(`倒计时字模 ${(got / 1024).toFixed(1)} / ${(total / 1024).toFixed(1)} KB…`);
      },
    });

    status('倒计时字模已落盘；同步时间并设置目标日期…');
    const now = new Date();
    const date = [...le16(now.getFullYear()), now.getMonth() + 1, now.getDate(),
      now.getHours(), now.getMinutes(), now.getSeconds()];
    await request8250([0x30, ...date], 9, '同步本机时间');
    await request8250([0x31, ...le16(f.year), f.month, f.day], 8, '写入倒计时目标日期');

    const verdict = await showCard8250(p.id, '倒计时卡', p.opLayout, p.opRead);
    if (verdict && verdict.result !== 2 && verdict.result !== 4) {
      throw new Error(cardShowMessage('倒计时卡', verdict, '', false) +
        `动态字模已落盘（${(built.bytes / 1024).toFixed(1)} KB），可稍后再点一次推送。`);
    }
    status(`倒计时卡已上屏（动态字模 ${(built.bytes / 1024).toFixed(1)} KB` +
      `${result.blocks ? ` / ${result.blocks} 块` : ''}）。当前一言包已被这张卡替换；` +
      '以后要同时显示一言和倒计时，需要固件新增一张卡片。', 'good');
  }

  async function push8250Calendar() {
    const card = await request8250([0x33], 23, '读取月历状态');
    if (!(card[31] & 1) && !card[20]) throw new Error('价签未加载月历字库，无法显示月历。');
    const before = await read8250Panel();
    if (before.busy) throw new Error('价签屏幕正在忙，请稍后再试。');

    const now = new Date();
    const date = [...le16(now.getFullYear()), now.getMonth() + 1, now.getDate(),
      now.getHours(), now.getMinutes(), now.getSeconds()];
    const clock = await request8250([0x30, ...date], 9, '同步本机时间');
    if (!date.every((value, index) => clock[index + 2] === value)) throw new Error('价签读回的时间与发送值不一致。');
    const shown = await request8250([0x32, 2], 3, '显示月历');
    if (shown[2] !== 2) throw new Error('价签未确认月历版式。');

    status('已同步本机时间，正在刷新月历…');
    const deadline = Date.now() + 125000;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 750));
      let panel;
      try { panel = await read8250Panel(); }
      catch (error) { throw new Error('月历刷新结果未确认：' + error.message, { cause: error }); }
      if (panel.done !== ((before.done + 1) & 0xffff) || panel.busy || panel.idLength) continue;
      if (panel.result === 3 || panel.faults !== before.faults) {
        throw new Error('月历刷新失败（屏幕错误 ' + panel.reason + '）。');
      }
      if (panel.result === 2) {
        status('月历已刷新。', 'good');
        return;
      }
    }
    status('月历刷新结果未确认，请查看价签。', 'warn');
  }

  async function sendRest(year, rows, payload) {
    // Since tag 0.6.3 the 0x40 answer is C0 <ok> <have>: have=1 means the tag already holds
    // exactly this table (matched by CRC), so rows and the 0x42 commit can be skipped.
    const start = await setFrame([0x40, ...le16(year), rows.length], 0xc0, 3, '开始同步调休');
    if (start[2] === 1) return;
    const batch = Math.floor((payload - 1) / 3);
    for (let i = 0; i < rows.length; i += batch) {
      await ble.writeWithResponse(Uint8Array.from([0x41, ...rows.slice(i, i + batch).flat()]));
    }
    const p = await request([0x42], 0xc2, 2, '核对调休条数');
    if (p[1] !== rows.length) throw new Error(`调休条数不符（${p[1]}/${rows.length}）`);
  }

  async function sendQuotes(blob, payload) {
    const count = blob[4], crc = ble.crc32(blob);
    const start = await setFrame([0x51, count, ...le16(blob.length), ...le16(crc), ...le16(crc >>> 16)], 0xd1, 3, '开始上传一言');
    if (start[2] !== count) throw new Error('价签回执的一言条数不符');
    for (let offset = 0; offset < blob.length; offset += payload - 1) {
      await ble.writeWithResponse(Uint8Array.from([0x52, ...blob.subarray(offset, offset + payload - 1)]));
    }
    const p = await request([0x53], 0xd3, 5, '提交一言并回读');
    const got = (p[2] << 8) | p[3];
    const reason = ['', '未开始接收', '长度不足', 'CRC32 不匹配', '整包格式无效', 'Flash 回读不一致'];
    if (p[1]) throw new Error(`一言保存失败：${reason[p[1]] || '状态 ' + p[1]}（${got}/${blob.length} B）`);
    if (got !== blob.length || p[4] !== count) throw new Error('一言回读的长度或条数不符');
  }

  /* 固定文案一言：网页统计用字 -> canvas 栅格化成 24/16 px -> 打 RPK1 -> kind 4 推到 64 KiB 一言区
   * （R0.4.0；旧固件没有 limits.quote，退回 kind 3 整包替换 88 KiB 资产区）。推送完成后发
   * 0x32 <cardMode> 选卡刷屏：8250 已有 DISP_QUOTE 渲染器（0.8.3 起）。字库和文案同包同提交，
   * 且新固件下这一包落在 0x66000，永远碰不到构建期字模/图标。 */
  async function pushAssetQuote(rows) {
    const Q = window.QUOTEPACK;
    const core = window.OTA_CORE;
    const fonts = window.INK_FONTS;
    const quoteCap = capsHandle && capsHandle.limits ? (capsHandle.limits.quote || 0) : 0;
    const useQuote = quoteCap > 0;
    if (!Q || !core || !fonts || (!useQuote && !window.QUOTEPACK_BASE_B64)) {
      throw new Error('缺少 quotepack.js / ota-core.js / fonts.js 或基础资产包，无法生成一言资产');
    }
    if (!rows.length) throw new Error('请先填写固定文案的一言');
    const cps = Q.quoteChars(rows);
    if (!cps.length) throw new Error('文案里没有可打包的字符');

    const family = fonts.currentFamily() || 'Microsoft YaHei';
    const threshold = 150;
    const bold = typeof fonts.currentBold === 'function' ? fonts.currentBold() : false;
    const raster = fonts.makeRaster(family, threshold, bold);
    const sizes = quoteFaces();

    const glyphSets = new Map(sizes.map(([px]) => [px, []]));
    let done = 0;
    for (const [px] of sizes) {
      const stride = (px + 7) >> 3;
      const cell = stride * px;
      const { px: chosen, baseline } = raster.choosePx(cps, px, px);
      for (const cp of cps) {
        const g = raster.packGlyph(cp, chosen, px, px, baseline);
        if (g.bits.length === cell) glyphSets.get(px).push({ cp, bits: g.bits });
        if (++done % 64 === 0) {
          status(`正在栅格化用字 ${done}/${cps.length * sizes.length}…`);
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
      }
    }

    status('正在打包 RPK1 资产…');
    const fw = (capsHandle && capsHandle.fw) || '';
    const kind = useQuote ? 4 : 3;
    let built;
    if (useQuote) {
      // Faces carry their own id and cell: 10 = body, 11 = title/source, whatever the size this panel needs.
      built = Q.buildQuote({
        rows, fw, day: civilDay(),
        faces: sizes.map(([px], i) => ({ id: i === 0 ? Q.ID_FONT24 : Q.ID_FONT16, w: px, h: px, glyphs: glyphSets.get(px) })),
      });
    } else {
      const font16 = sizes.length > 1;
      built = Q.build(Uint8Array.from(atob(window.QUOTEPACK_BASE_B64), (c) => c.charCodeAt(0)), {
        rows, fw, font16, day: civilDay(),
        glyphs24: glyphSets.get(24) || [],
        glyphs16: font16 ? glyphSets.get(16) : [],
      });
    }
    Q.verify(built.body);
    const cap = quoteCap || (capsHandle ? capsHandle.limits.asset : 0);
    if (cap && built.bytes > cap) {
      throw new Error(`资产包 ${built.bytes} B 超过价签上限 ${cap} B`);
    }
    const crc = Q.crc32(built.body);
    const pkg = {
      body: built.body, len: built.bytes, crc,
      seq: 1, sha: new Uint8Array(32), sig: new Uint8Array(64), keyId: 0,
    };
    status(`正在推送${useQuote ? '一言资产' : '资产包'} ${(built.bytes / 1024).toFixed(1)} KB（${built.chars} 字）…`);
    const result = await core.objPush(ble, pkg, {
      kind,
      meta: core.objId(kind, built.bytes, crc),
      endPayload: false,                      // kind 3/4 收尾是裸 0x22
      beginTimeoutMs: 30000,                  // 8250 的擦除 + 面板启动窗口
      abortFirst: true,
      durable: typeof ble.objPushBlock !== 'function' && await core.objFlushSupported(ble),
      stage: (s) => status(`资产包推送：${s}…`),
      progress: (got, total) => {
        if (got !== total) status(`资产包推送 ${(got / 1024).toFixed(1)} / ${(total / 1024).toFixed(1)} KB…`);
      },
    });
    status(`固定文案一言资产已推送：${rows.length} 条 / ${built.chars} 字 / ` +
      `${(built.bytes / 1024).toFixed(1)} KB${result.blocks ? `（${result.blocks} 块）` : ''}。`, 'good');

    // 8250 的选卡即刷：0x32 6（DISP_QUOTE）让固件从刚落的 RPK1 里画一言卡。发完等这一帧画完
    // （showCard8250 自己等，约 25 s；忙时回的状态 5 也在这里被等掉）。
    // id 取当前卡的 CAPS 值，不写死 6 - 将来 id 变了只需改固件 CAPS。
    const verdict = await showCard8250(cardMode(), '一言卡');
    if (verdict && verdict.result !== 2 && verdict.result !== 4) {
      throw new Error(cardShowMessage('一言卡', verdict, '', false) +
        `资产已落盘（${(built.bytes / 1024).toFixed(1)} KB），可稍后再点一次推送。`);
    }
    status(`固定文案一言已上屏：${rows.length} 条 / ${built.chars} 字 / ` +
      `${(built.bytes / 1024).toFixed(1)} KB。价签按日期每天轮播一条。`, 'good');
  }

  async function refreshCard(summary, op = 0x45) {
    const startedAt = Date.now();
    status(summary + ' 正在请求刷屏…');
    let reply;
    try { reply = await ble.requestCardRefresh(op); }
    catch (error) { throw new Error(summary + ' 刷新请求发送失败：' + error.message, { cause: error }); }
    // 回执永远是 <op|0x80> <ok> …；只有 8359 的 0xC5 还多一个「这次画不画」字节。
    const expected = (op | 0x80) & 0xff;
    if (reply && (reply[0] !== expected || reply.length < 2 || reply[1] !== 0 ||
        (expected === 0xc5 && (reply.length !== 3 || reply[2] > 1)))) {
      throw new Error(summary + ' 刷新回执异常，请读取价签状态。');
    }
    if (expected === 0xc5 && reply?.[2] === 0) {
      status(summary + ' 价签报告本次跳过刷屏，请查看当前屏幕内容。', 'warn');
      return;
    }
    const result = reply ? '价签已受理刷新。' : '刷新命令已发送，未收到价签回执。';
    status(summary + ' ' + result + ' 整刷约需 25 秒，期间蓝牙可能断开。', 'warn');
    /* The C5 reply arrives *before* the render starts, and the 0xC6 total measured on the
     * 7.5" tag is ~36 s (pre ~10 s + waveform ~25 s; epd.c allows up to 30 s of waveform).
     * 32 s unlocked while the tag was still blocked - a second push in that window is lost. */
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, 42000 - (Date.now() - startedAt))));
    status(summary + ' ' + result + ' 请查看屏幕确认。', 'warn');
  }

  /* 一次推送需要知道的东西，两个来源各填一份：
   *   caps     = 设备自报（cards[] 的 id/family/fields + ops.card/show/status）
   *   legacy   = 无 CAPS 的镜像，沿用今天这张硬编码表（仅 fallback，见 §9）
   * 后面的流程只读这份 profile，不再有第二个“机型判断”。 */
  function pushProfile() {
    const ops = capsHandle ? capsHandle.ops : null;
    const card = currentCard();
    if (ops && card) {
      // §4 的位置约定：card[0] 版式、card[1] 刷新、card[2] 读回；只有一字节的设备是"选卡即刷"。
      return {
        caps: true, name: card.name, id: card.id, fields: card.fields, family: card.family,
        opLayout: ops.card[0], opRender: ops.card[1] || 0, opRead: ops.card[2] || 0,
        opShow: ops.show[0] || 0, full: !!ops.card[1],
        textCap: capsHandle && capsHandle.limits ? (capsHandle.limits.text || 0) : 0,
        week: card.fields.includes('ym'),
        rest: card.fields.includes('ym'),
        weather: card.family === 'weather',
        countdown: card.fields.includes('title') && card.fields.includes('date'),
        quotes: card.fields.includes('quote'),
        moon: card.family === 'moon',
        needsPlace: card.family === 'weather' || card.family === 'day',
      };
    }
    const mode = cardMode();
    return {
      caps: false, name: LEGACY_MODES[mode] || '卡片', id: mode, fields: currentFields(), family: '',
      opLayout: 0x44, opRender: 0x45, opRead: 0x46, opShow: 0x14, full: true, textCap: 0,
      week: mode <= 2, rest: mode <= 2, weather: legacyWeatherMode(mode), countdown: mode === 4,
      quotes: mode === 5, moon: mode === 7, needsPlace: legacyWeatherMode(mode),
      legacy8250: legacy8250Panel(),
    };
  }

  async function pushCard() {
    if (capsHandle && !currentCard()) {
      throw new Error(capsHandle.cards.length
        ? '先选一张卡片'
        : '这台设备的 CAPS 里没有卡片（' +
          (capsHandle.role === 'rescue' ? '救援镜像只做固件升级' : '这张镜像不画卡') + '），没有可推送的内容。');
    }
    const card = currentCard();
    if (card && card.family === ASSET_QUOTE_FAMILY) {
      // CAPS 明确的资产包能力：和 8359 的随机一言是两条完全不同的路径，也不需要刷屏。
      return pushAssetQuote(fixedQuoteRows());
    }
    const p = pushProfile();
    if (p.legacy8250) {
      // legacy-8250 (§9): no CAPS, no 0x17, and its own select-card protocol. Only its month card
      // exists in this page; the CAPS path above never comes through here.
      if (cardMode() !== 1) throw new Error('这台 8250 在此页支持月历，请选择「月历」。');
      return push8250Calendar();
    }
    if (!p.caps) {
      // 会话已经读到当前价签的规格，先核对再取天气。
      if (!legacyPanelSupported()) {
        throw new Error('这些卡片需要 800 × 480 黑白红价签' +
          (link?.panel ? '，当前连上的是 ' + panelLabel(link.panel) : '') + '。');
      }
    }
    if (!p.opLayout) throw new Error('这台设备的 CAPS 没有给出版式命令（ops.card 为空），卡片页不可用。');
    if (p.caps && p.family === 'image') throw new Error('「' + p.name + '」就是传图：请到图片页发送图像。');
    if (p.needsPlace) await ensureGatewayCfg();
    const week = p.week ? Number($('cardWeek').value) : 0;
    // 0.9.33 countdown on a select-only 8250: title/body go into the shared dynamic-text pack (kind 4), not
    // into 8359's 0x50 packet. Keep `countdown` null so the old "no write op" guard does not fire; the
    // dedicated branch below builds the pack, sets 0x31 and shows the card.
    const dynamicCountdown = p.caps && p.countdown && p.family === 'countdown' && !p.full && !!p.textCap;
    const countdown = p.countdown && !dynamicCountdown ? countdownPacket() : null;
    const quotes = p.quotes ? quoteBlob(quoteRows()) : null;
    const place = p.needsPlace ? location() : null;
    const year = new Date().getFullYear();
    status('正在准备' + p.name + '…');
    const [forecastData, holidays] = await Promise.all([
      place ? fetchWeather(place) : null,
      p.rest ? holidayRows(year) : null,
    ]);
    const now = new Date();
    const rows = now.getFullYear() === year ? holidays : null;
    const weather = forecastData ? weatherPacket(forecastData, dateKey(now)) : null;
    // 0x46 读回只有在设备把读回命令列进 ops.card 时才存在（§4 的第三个位置）。
    const initial = p.opRead ? await readCard(p.opRead) : null;
    if (p.moon && initial && !(initial.flags & 0x20)) {
      throw new Error('这台价签的固件不支持月相，请先升级价签。');
    }
    const mtu = p.moon ? 23 : await ble.queryMtu();
    const payload = Math.min(243, mtu - 3);
    if (weather && weather.length > payload) {
      throw new Error(`此连接的 ATT MTU 为 ${mtu}，天气卡片需要至少 ${weather.length + 3}。请用支持较大 MTU 的设备连接。`);
    }
    if (countdown && countdown.length > payload) throw new Error(`此连接最多可发送 ${payload} 字节，请缩短倒计时标题或正文`);

    /* Read the clock again right before the frame goes out: `now` was taken before two BLE
     * round-trips (readCard, queryMtu), and whatever seconds that took would come straight back
     * as the tag running late by the same amount. */
    const at = new Date();
    // The tag receives civil time. The moon table and daily rollover use UTC+8.
    const offset = p.moon ? 480 : -at.getTimezoneOffset();
    const civil = new Date(at.getTime() + offset * 60000);
    const month = civil.getUTCMonth() + 1;
    const day = civil.getUTCDate();
    const notes = [];
    if (p.full) {
      await setFrame([0x37, ...le16(civil.getUTCFullYear()), month, day,
        civil.getUTCHours(), civil.getUTCMinutes(), civil.getUTCSeconds()],
        0xb7, 2, p.moon ? '同步北京时间' : '同步本机时间');
      if (rows) await sendRest(year, rows, payload);
      else if (p.rest) notes.push('本次未同步调休表');
      if (weather) await setFrame(weather, 0xc3, 2, '写入天气');
      if (countdown) {
        const ack = await setFrame(countdown, 0xd0, 4, '写入倒计时');
        if (ack[2] || ack[3]) notes.push(`标题缺 ${ack[2]} 字，正文缺 ${ack[3]} 字`);
      }
      if (quotes) {
        status(`正在保存 ${quotes[4]} 条一言…`);
        await sendQuotes(quotes, payload);
        notes.push(`${quotes[4]} 条已通过 Flash 回读`);
      }
      if (initial && !initial.fonts && (p.quotes || p.countdown)) {
        notes.push('价签未报告加载 U5 字库，部分字可能显示为方框');
      }
    }
    const city = encoder.encode(shortCity(place?.city ?? ''));
    if (p.full) {
      await setFrame([p.opLayout, p.id ?? cardMode(), week, 0, city.length, ...city],
        p.opLayout | 0x80, 2, '设置卡片版式');
    } else {
      // Select-only device: the 0x32 frame carries the card id and both selects and shows. The 8250 has no
      // separate layout/render frame, so any data the card needs must already be on the tag (the month reads
      // its RTC, the weather card its LINK/1 cache). 0.9.33 adds one dynamic-text path: the title/body are
      // measured from the same shared 64 KiB pack the quote card uses, then 0x31 sets the target and 0x32 shows.
      if (dynamicCountdown) {
        const f = countdownFields();
        await pushDynamicCountdown(p, f);
        return;
      }
      if (countdown || quotes) {
        throw new Error('这台设备的 CAPS 只给了选卡命令（ops.card=' + p.opLayout + '），' +
          '没有倒计时/一言的写入命令；这张卡需要先在固件里补上 ops 再推。');
      }
      if (p.week) {
        const t = new Date();
        const date = [...le16(t.getFullYear()), t.getMonth() + 1, t.getDate(),
          t.getHours(), t.getMinutes(), t.getSeconds()];
        await request8250([0x30, ...date], 9, '同步本机时间');
      }
      if (weather) notes.push('天气数据取自价签自己的缓存');
      /* 选卡即刷 = 一帧 20–30 s 的面板工作。0x32 的 `B2 00` 只是收下，玻璃是后来才画的，
       * 这中间再发一条 0x32 会拿到状态 5（busy）—— 以前这里把 5 直接当失败抛给用户，
       * 用户看到的就是「天气被价签拒绝（状态 5）」。showCard8250() 等上一帧、把 5 等掉、
       * 再等本帧画完，并按 0x0E 的真实结果说话。 */
      const verdict = await showCard8250(p.id, p.name, p.opLayout, p.opRead, p.week ? [week] : []);
      const extra = notes.join('；');
      status(cardShowMessage(p.name, verdict, extra, p.weather),
        verdict && verdict.result === 3 ? 'bad' : verdict && verdict.result === 5 ? 'warn' : 'good');
      return;
    }
    const saved = p.opRead ? await readCard(p.opRead) : null;
    if (saved) {
      if (saved.mode !== (p.id ?? cardMode()) || !saved.clock || saved.month !== month || saved.day !== day ||
          ((saved.flags >> 2) & 1) !== week || (weather && (saved.weather !== weather[1] || (saved.flags & 3) !== 3)) ||
          (countdown && !saved.countdown) || (quotes && saved.quotes !== quotes[4])) {
        throw new Error('价签读回的卡片状态与发送内容不一致');
      }
    }
    await refreshCard(p.name + '已写入' + (notes.length ? '（' + notes.join('；') + '）' : '') + '。',
      p.opRender || p.opShow || null);
  }

  async function showCardStatus() {
    const shown = currentCard();
    if (shown && shown.family === ASSET_QUOTE_FAMILY) {
      // 资产包能力没有可显示卡，0x46 读的 disp 不会是它；别用卡片状态误导用户。
      status('固定文案一言是资产包能力：资产推送后由 RPK1 携带，价签这一版不显示该卡。' +
        '再次推送可更新文案与字模。', 'good');
      return;
    }
    if (legacy8250Panel()) {
      const p = await request8250([0x33], 23, '读取月历状态');
      status(`价签时间 ${(p[2] | (p[3] << 8))}-${pad(p[4])}-${pad(p[5])} ${pad(p[6])}:${pad(p[7])}:${pad(p[8])}` +
        ` · 月历字库${p[31] & 1 ? '内置' : p[20] ? '已加载' : '未加载'}` +
        (p[19] ? ' · 屏幕刷新中' : ''), 'good');
      return;
    }
    const opRead = capsHandle ? (capsHandle.ops.card[2] || 0) : 0x46;
    if (!opRead) {
      status('这台设备的 CAPS 没有列出读回命令（ops.card 第三位），读不到卡片状态。', 'warn');
      return;
    }
    const info = await readCard(opRead);
    if (opRead === 0x33) {
      // The 8250 reports no card id, only its clock and what it has cached; say exactly that.
      status(`价签时间 ${info.year}-${pad(info.month)}-${pad(info.day)} ` +
        `${pad(info.hours)}:${pad(info.minutes)}:${pad(info.seconds)}` +
        ` · 月历字库${info.fonts ? '内置' : info.assetReady ? '已加载' : '未加载'}` +
        ` · 天气缓存${info.wxHave ? '有（' + info.wxChanges + ' 次更新）' : '无'}` +
        (info.busy ? ' · 屏幕刷新中' : ''), 'good');
      return;
    }
    const name = capsHandle
      ? ((capsHandle.cards.find((card) => card.id === info.mode) || {}).name || ('卡片 ' + info.mode))
      : (LEGACY_MODES[info.mode] || '未知版式');
    status(`${name} · ${info.clock ? `${pad(info.month)}-${pad(info.day)}` : '时间未同步'}` +
      ` · 天气 ${info.weather} 天 · 调休 ${info.rest} 条 · 倒计时${info.countdown ? '已设置' : '未设置'}` +
      ` · 一言 ${info.quotes} 条${info.quotes ? `（第 ${info.slot + 1} 条）` : ''}` +
      ` · U5 字库${info.fonts ? '已加载' : '未加载'} · 上次整刷 ${info.totalMs ? info.totalMs + ' ms' : info.busyMs + ' ms'}` +
      (info.preMs && info.totalMs ? `（准备 ${info.preMs} ms + 波形 ${info.busyMs} ms）` : ''), 'good');
  }

  async function nextQuote() {
    if (legacy8250Panel()) throw new Error('这台 8250 在此页支持月历，请选择「月历」。');
    const current = await readCard();
    if (current.mode !== 5) throw new Error('价签当前未显示每日一言，请先推送该卡片');
    if (current.quotes < 2) throw new Error('价签至少要缓存两条一言才能切换');
    const p = await request([0x54], 0xd4, 3, '切换一言');
    if (p[1] !== current.quotes || p[2] >= p[1]) throw new Error('一言切换回执无效');
    await refreshCard(`已切换至第 ${p[2] + 1}/${p[1]} 条一言。`);
  }

  // Every card operation is a session: connect on demand, disconnect in the transport's finally.
  const run = (action) => ble.session(async () => { status(''); await action(); }, (error) => status(error, 'bad'));
  function pushSelectedCard() {
    const p = pushProfile();
    if (!ble.selectCardAndSync || !p.weather || p.opLayout !== 0x32 || p.opRead !== 0x33 || p.full)
      return run(pushCard);

    return ble.runBusy(async () => {
      const deadline = Date.now() + CARD_FRAME_BUDGET_MS;
      status(p.name + '正在切换并同步数据…');
      for (;;) {
        const result = await ble.selectCardAndSync(p.id);
        if (result.status === 0) {
          if (result.synced)
            status(p.name + '已切换，数据同步完成，价签会自行刷新。', 'good');
          else
            status(p.name + '已切换，数据同步未完成，网关会继续尝试。', 'warn');
          return;
        }
        if (result.status !== 5) throw new Error(p.name + '切换失败（状态 ' + result.status + '）');
        if (Date.now() >= deadline) throw new Error(p.name + '切换超时，价签仍在忙。');
        status('价签正在刷屏，稍后重试切换…', 'warn');
        await delay(3000);
      }
    }, (error) => status(error, 'bad'));
  }
  const search = () => inputTask(searchCities, 'cardWeatherStatus');
  $('cardPush').addEventListener('click', pushSelectedCard);
  $('cardRead').addEventListener('click', () => run(showCardStatus));
  $('cardQuoteNext').addEventListener('click', () => run(nextQuote));
  $('cardSearch').addEventListener('click', search);
  $('cardCitySearch').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); void search(); } });
  $('cardLocations').addEventListener('change', (e) => {
    const place = results[e.target.value];
    if (!place) return;
    locationDirty = true;
    $('cardLat').value = place.latitude;
    $('cardLon').value = place.longitude;
    $('cardCity').value = place.name;
    locationChanged();
  });
  $('cardFetchWeather').addEventListener('click', () => inputTask(async () => {
    await ensureGatewayCfg();
    return fetchWeather(location());
  }, 'cardWeatherStatus'));
  $('cardQuoteFetch').addEventListener('click', () => inputTask(fetchQuotes, 'cardQuoteStatus'));
  $('cardQuoteDemo').addEventListener('click', () => {
    $('cardQuoteRows').value = demoQuotes.join('\n');
    $('cardQuoteStatus').textContent = '';
    updateForm();
    persist();
  });
  $('cardQuoteFixedDemo').addEventListener('click', () => {
    $('cardQuoteFixedRows').value = demoQuotes.join('\n');
    $('cardQuoteStatus').textContent = '';
    updateForm();
    persist();
  });
  for (const id of settingsIds) {
    const onEdit = () => {
      if (['cardLat', 'cardLon', 'cardCity'].includes(id)) {
        locationDirty = true;
        locationChanged();
      } else { updateForm(); persist(); }
    };
    /* select 在部分浏览器/辅助技术上只发 change 不发 input，所以两个都听。 */
    $(id).addEventListener('input', onEdit);
    $(id).addEventListener('change', onEdit);
  }
  $('cardCfgHint').hidden = !gatewayUI;
  if (gatewayUI) $('cardCfgHint').textContent = '默认沿用高级设置里的城市和坐标；在这里修改会自动同步回高级设置。';
  window.addEventListener('ink:tab', (event) => {
    if (event.detail?.tab === 'cards') void ensureGatewayCfg(true);
  });
  window.addEventListener('ink:cardcfg', (event) => {
    const cfg = event.detail;
    if (!gatewayUI || !cfg || cfg.source === 'cards') return;
    cfgLoaded = true;
    applyGatewayCfg(cfg, true);
  });
  restore();
  locationChanged();
  void ensureGatewayCfg();
  ble.subscribe((state) => {
    link = state;
    updateControls();
    void syncCaps(state);
  });
  if (window.INK_CAPS && window.INK_CAPS.subscribe) window.INK_CAPS.subscribe(onCaps);
  applyModeOptions();
  updateForm();
})();
