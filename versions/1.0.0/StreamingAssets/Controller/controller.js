/*
 * Racetastic phone controller.
 *
 * The phone is a gamepad for the game that serves this page: it opens a WebSocket to /ws on the
 * same address, says hello, and then sends the whole state of its controls in small binary
 * frames. The protocol and the controls are described in Docs/Plans/phone-controller.md; the
 * game's server is written from the same document, so the constants below must not drift.
 *
 * The page is plain http (not a secure context), so it uses no service worker, wake lock,
 * motion sensors or crypto.randomUUID. Written as ES5 so that old iPhones run it.
 */
(function () {
  'use strict';

  /* ===== Protocol ===== */

  var ProtocolVersion = 1;
  var SocketPath = '/ws';

  // Input frame, 14 bytes, little endian:
  //   0 u8  frame type (1)        1 u8  reserved (0)
  //   2 u16 sequence number       4 u32 this phone's clock, ms
  //   8 u16 buttons              10 i8  left stick X, -127 left .. 127 right
  //  11 i8  left stick Y, -127 down .. 127 up
  //  12 u8  left trigger (brake) 13 u8  right trigger (accelerate)
  var InputFrameType = 1;
  var InputFrameBytes = 14;
  var StickMax = 127;
  var TriggerMax = 255;

  // Button bits in the frame's button word.
  var Bit = {
    South: 0,          // A: choose
    East: 1,           // B: back
    West: 2,           // X: use pickup
    North: 3,          // Y: respawn
    Start: 4,          // pause
    Select: 5,
    DpadUp: 6,
    DpadDown: 7,
    DpadLeft: 8,
    DpadRight: 9,
    LeftShoulder: 10,
    RightShoulder: 11
  };
  var BitCount = 12;

  // Frames go out 60 a second in the drive layout, always, so the game can measure the link.
  // In the menu layout they go out on a change and otherwise 10 a second.
  var DriveFrameMs = 1000 / 60;
  var MenuFrameMs = 1000 / 10;
  // A tapped button is down in at least this many frames, and for as long as that many frames
  // take at 60 a second, so a tap is never shorter than a frame of the game. The same holds for
  // the gap before the same button can go down again.
  var PulseFrames = 3;
  var PulseMs = PulseFrames * DriveFrameMs;
  // A change of the stick alone is sent at once only if the last frame is at least this old;
  // buttons and pedals are always sent at once. Keeps a 120 Hz touch screen near 120 frames a second.
  var MinSendGapMs = 8;

  /* ===== Link ===== */

  // Reconnecting: first wait, longest wait, and how fast the wait grows.
  var RetryMinMs = 500;
  var RetryMaxMs = 3000;
  var RetryGrowth = 1.6;
  // The game pings once a second. Hearing nothing for this long means the link is dead even if
  // the socket has not noticed (a phone that left the Wi-Fi keeps its socket "open" for a long
  // time), so the phone drops it and connects again.
  var LinkSilenceMs = 5000;

  /* ===== Gestures: millimetres of thumb travel on the glass ===== */

  // Steering: full lock this far from where the thumb landed; beyond it the centre follows.
  var SteerLockMm = 10;
  // Part of the lock distance around the centre that gives no steering.
  var SteerDeadZone = 0.06;
  // Above 1 makes the middle of the range gentler than a straight ramp, for small corrections.
  var SteerExponent = 1.4;
  // Pedals: sliding this far down from where the thumb landed brakes. Sliding up moves that
  // starting point up with the thumb, and sliding further down drags it along, so the brake is
  // always this far below the highest point and lets go after BrakeReleaseMm back up.
  var BrakeSlideMm = 8;
  var BrakeReleaseMm = 3;
  // Fire: an upward move at least this fast, over at least this distance, within this time.
  // Only travel above the pedals' starting point counts, so coming back up from the brake is
  // not a flick.
  var FlickSpeedMmPerS = 200;
  var FlickMinTravelMm = 6;
  var FlickWindowMs = 100;
  // No second flick this soon after one, and none this soon after letting go of the brake.
  var FlickRearmMs = 250;
  var FlickAfterBrakeMs = 200;
  // Menu: moving this far is a swipe (one step per touch); lifting before that is a tap.
  var SwipeMm = 6;
  // The corner buttons act on lifting the thumb, and only if it has not wandered further than this.
  var ButtonSlopMm = 8;

  // CSS says 96 px per inch (3.78 px per mm), and the page measures that from a 100mm box. A
  // phone, though, lays a page out at about 160 px per real inch (iPhones 152 to 163, Android
  // about 160), so a real millimetre under the thumb is about this many CSS millimetres. Set it
  // to 1 to have every distance above in plain CSS millimetres.
  var CssMmPerThumbMm = 1.64;
  var FallbackPxPerCssMm = 96 / 25.4;

  /* ===== Feedback ===== */

  var TickBuzzMs = 8;
  var FireBuzz = [25];
  var ItemBuzz = [40, 60, 40];
  var RespawnBuzz = [90, 70, 90];
  var MaxBuzzEntries = 16;
  var MaxBuzzMs = 5000;
  // Sounds for phones that cannot vibrate: [frequency Hz, length ms, loudness 0..1] in turn.
  var Voices = {
    tick: [[900, 16, 0.035]],
    fire: [[1400, 50, 0.06]],
    item: [[880, 60, 0.06], [1320, 90, 0.06]],
    respawn: [[660, 90, 0.06], [660, 90, 0.06]]
  };
  var VoiceGapMs = 30;
  // The game's own buzzes become a low note per "on" time.
  var GameNoteHz = 150;
  var GameNoteMaxMs = 250;
  var GameNoteGain = 0.09;
  // How long the mark of a gesture (the "flash" class) stays on its element. Longer than the
  // longest one-shot animation in controller.css.
  var FlashMs = 400;

  /* ===== Staying awake ===== */

  // A playing video keeps a phone's screen on. The page makes its own from a small canvas (no
  // video file). Chrome counts a video that is on screen and not tiny; Safari on iPhone only one
  // that also has sound, so there the stream gets a silent sound track too, unless the player
  // switched feedback off.
  var KeepAwakeVideo = true;
  var KeepAwakeSoundTrackOnIPhone = true;

  var StoragePrefix = 'racetastic.';
  var DefaultName = 'Player';
  var MaxNameLength = 16;

  /* ===== Small helpers ===== */

  function noop() {}

  function now() {
    return window.performance && performance.now ? performance.now() : Date.now();
  }

  function clamp(value, low, high) {
    return value < low ? low : value > high ? high : value;
  }

  function byId(id) {
    return document.getElementById(id);
  }

  // localStorage can be missing or refuse (private browsing): then the value lives in memory.
  var memory = {};

  function load(key, fallback) {
    try {
      var stored = window.localStorage.getItem(StoragePrefix + key);
      if (stored !== null && stored !== undefined) {
        return stored;
      }
    } catch (e) { /* fall through to memory */ }
    return Object.prototype.hasOwnProperty.call(memory, key) ? memory[key] : fallback;
  }

  function save(key, value) {
    memory[key] = value;
    try {
      window.localStorage.setItem(StoragePrefix + key, value);
    } catch (e) { /* memory has it */ }
  }

  // The id by which the game gives this phone its gamepad back. Made once, 32 hex digits.
  function phoneId() {
    var id = load('id', '');
    if (!/^[0-9a-f]{32}$/.test(id)) {
      var bytes = new Uint8Array(16);
      var source = window.crypto || window.msCrypto;
      var i;
      if (source && source.getRandomValues) {
        source.getRandomValues(bytes);
      } else {
        for (i = 0; i < bytes.length; i++) {
          bytes[i] = Math.floor(Math.random() * 256);
        }
      }
      id = '';
      for (i = 0; i < bytes.length; i++) {
        id += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
      }
      save('id', id);
    }
    return id;
  }

  function cleanName(text) {
    var name = String(text === null || text === undefined ? '' : text)
      .replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').replace(/^ | $/g, '');
    // Cut on whole characters where the browser can, so an emoji is not halved.
    var letters = Array.from ? Array.from(name) : name.split('');
    name = letters.slice(0, MaxNameLength).join('').replace(/ $/, '');
    return name || DefaultName;
  }

  /* ===== The frame ===== */

  // Controls as numbers ready for the frame, from buttons (a bit mask), x and y (-1..1, left and
  // down negative) and lt and rt (0..1).
  function quantise(controls) {
    return {
      buttons: controls.buttons & 0xFFFF,
      x: Math.round(clamp(controls.x, -1, 1) * StickMax),
      y: Math.round(clamp(controls.y, -1, 1) * StickMax),
      lt: Math.round(clamp(controls.lt, 0, 1) * TriggerMax),
      rt: Math.round(clamp(controls.rt, 0, 1) * TriggerMax)
    };
  }

  function sameInput(a, b) {
    return a.buttons === b.buttons && a.x === b.x && a.y === b.y && a.lt === b.lt && a.rt === b.rt;
  }

  function encodeFrame(sequence, clockMs, input) {
    var buffer = new ArrayBuffer(InputFrameBytes);
    var view = new DataView(buffer);
    view.setUint8(0, InputFrameType);
    view.setUint8(1, 0);
    view.setUint16(2, sequence & 0xFFFF, true);
    // Wraps at 2^32; the game only looks at differences.
    view.setUint32(4, Math.round(clockMs) % 4294967296, true);
    view.setUint16(8, input.buttons, true);
    view.setInt8(10, input.x);
    view.setInt8(11, input.y);
    view.setUint8(12, input.lt);
    view.setUint8(13, input.rt);
    return buffer;
  }

  // Steering from the thumb's offset in lock distances (-1..1): a small dead zone, then a curve
  // that is gentler near the centre.
  function shapeSteer(offset) {
    var size = Math.abs(offset);
    if (size <= SteerDeadZone) {
      return 0;
    }
    var along = Math.min(1, (size - SteerDeadZone) / (1 - SteerDeadZone));
    return (offset < 0 ? -1 : 1) * Math.pow(along, SteerExponent);
  }

  /* ===== State. Everything the screen shows comes from here, through render(). ===== */

  var userAgent = navigator.userAgent || '';
  var isIPhone = /iPhone|iPad|iPod/.test(userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  var isAndroid = /Android/.test(userAgent);
  var canVibrate = typeof navigator.vibrate === 'function';

  var state = {
    screen: 'connect',      // 'connect', 'play' or 'full'
    link: 'idle',           // 'idle', 'connecting' (never joined yet), 'open' or 'lost'
    layout: 'menu',         // 'menu' or 'drive', as the game last asked
    player: 0,              // from 1, as the game numbered this phone
    name: DefaultName,
    item: false,            // the player holds a pickup
    respawn: false,         // the game offers a respawn
    autoAccel: load('autoAccel', '0') === '1',
    feedback: load('feedback', '1') !== '0',
    settingsOpen: false,
    portrait: false,
    // Counters: render() replays an effect when its counter moved.
    fx: { fire: 0, respawn: 0, pause: 0, back: 0, tap: 0, swipe: 0 },
    swipeDir: 'up',
    tapX: 0,
    tapY: 0
  };

  var id = '';
  var unit = FallbackPxPerCssMm * CssMmPerThumbMm;   // px per millimetre of thumb travel

  // Live touches by pointer id, and per drive zone in the order they landed. The newest touch in
  // a zone has the say; when it lifts, an older one that is still down takes over again.
  var touches = {};
  var steerTouches = [];
  var pedalTouches = [];
  var heldButtons = 0;      // bits of buttons a thumb is on right now

  var el = {};
  var zoneBox = { steer: null, pedal: null, menu: null };

  /* ===== Buttons that are tapped: pulses ===== */

  // Per button bit: phase 0 idle, 1 down, 2 the gap after; frames sent in the phase; when the
  // phase's first frame went out; and taps waiting their turn.
  var pulses = [];
  (function () {
    for (var i = 0; i < BitCount; i++) {
      pulses.push({ phase: 0, frames: 0, since: 0, queued: 0 });
    }
  })();

  function pulse(bit) {
    if (!canSend()) {
      return;   // nothing is kept for later: a tap made while cut off must not fire on return
    }
    var p = pulses[bit];
    if (p.phase === 0) {
      p.phase = 1;
      p.frames = 0;
    } else if (p.queued < 2) {
      p.queued++;
    }
  }

  // Moves each pulse on once its phase has had its frames and its time.
  function stepPulses(time) {
    for (var i = 0; i < BitCount; i++) {
      var p = pulses[i];
      if (p.phase !== 0 && p.frames >= PulseFrames && time - p.since >= PulseMs - 1) {
        if (p.phase === 1) {
          p.phase = 2;
          p.frames = 0;
        } else if (p.queued > 0) {
          p.queued--;
          p.phase = 1;
          p.frames = 0;
        } else {
          p.phase = 0;
        }
      }
    }
  }

  function countPulseFrames(time) {
    for (var i = 0; i < BitCount; i++) {
      var p = pulses[i];
      if (p.phase !== 0) {
        if (p.frames === 0) {
          p.since = time;
        }
        p.frames++;
      }
    }
  }

  function pulseBits() {
    var bits = 0;
    for (var i = 0; i < BitCount; i++) {
      if (pulses[i].phase === 1) {
        bits |= 1 << i;
      }
    }
    return bits;
  }

  function pulsesBusy() {
    for (var i = 0; i < BitCount; i++) {
      if (pulses[i].phase !== 0) {
        return true;
      }
    }
    return false;
  }

  function resetPulses() {
    for (var i = 0; i < BitCount; i++) {
      pulses[i].phase = 0;
      pulses[i].frames = 0;
      pulses[i].queued = 0;
    }
  }

  /* ===== Reading the controls ===== */

  function last(list) {
    return list.length ? list[list.length - 1] : null;
  }

  // The pads only count while the controller is up, held sideways and nothing covers it.
  function padLive() {
    return state.screen === 'play' && !state.portrait && !state.settingsOpen && !document.hidden;
  }

  // What the drive layout asks for right now: the touches in charge, steering -1..1 and the pedals.
  function driveNow() {
    var result = { steerTouch: null, pedalTouch: null, steer: 0, accel: false, brake: false };
    if (!padLive() || state.layout !== 'drive') {
      return result;
    }
    var s = last(steerTouches);
    var p = last(pedalTouches);
    result.steerTouch = s;
    result.pedalTouch = p;
    if (s) {
      result.steer = shapeSteer((s.x - s.centre) / (SteerLockMm * unit));
    }
    result.brake = !!(p && p.braking);
    result.accel = !result.brake && (!!p || state.autoAccel);
    return result;
  }

  function readControls() {
    var drive = driveNow();
    return {
      buttons: pulseBits() | heldButtons,
      x: drive.steer,
      y: 0,
      lt: drive.brake ? 1 : 0,
      rt: drive.accel ? 1 : 0
    };
  }

  /* ===== Sending ===== */

  var socket = null;
  var sequence = 0;
  var sent = { buttons: -1, x: 0, y: 0, lt: 0, rt: 0 };
  var sentAt = 0;
  var due = 0;              // when the next timed frame should go
  var frameTimer = 0;

  function canSend() {
    return state.link === 'open' && socket !== null && socket.readyState === 1;
  }

  function framePeriod() {
    return state.layout === 'drive' || pulsesBusy() ? DriveFrameMs : MenuFrameMs;
  }

  function armFrameTimer() {
    if (frameTimer) {
      clearTimeout(frameTimer);
    }
    frameTimer = setTimeout(frameTick, Math.max(0, due - now()));
  }

  function stopFrameTimer() {
    if (frameTimer) {
      clearTimeout(frameTimer);
      frameTimer = 0;
    }
  }

  function sendFrame(time, input, timed) {
    try {
      socket.send(encodeFrame(sequence, time, input));
    } catch (e) { /* the socket is on its way out; its close event follows */ }
    sequence = (sequence + 1) & 0xFFFF;
    sent = input;
    sentAt = time;
    countPulseFrames(time);
    // Timed frames keep to a steady beat; a frame sent early starts the beat again from itself.
    var period = framePeriod();
    due = timed && due + period > time ? due + period : time + period;
    armFrameTimer();
  }

  function frameTick() {
    frameTimer = 0;
    if (!canSend()) {
      return;
    }
    var time = now();
    if (time < due - 1) {
      armFrameTimer();
      return;
    }
    stepPulses(time);
    sendFrame(time, quantise(readControls()), true);
  }

  // After any change of the controls: sends at once what must not wait.
  function pump() {
    if (!canSend()) {
      return;
    }
    var time = now();
    stepPulses(time);
    var input = quantise(readControls());
    if (sameInput(input, sent)) {
      return;
    }
    var edge = input.buttons !== sent.buttons || input.lt !== sent.lt || input.rt !== sent.rt;
    if (edge || time - sentAt >= MinSendGapMs) {
      sendFrame(time, input, false);
    }
  }

  // Sends a frame now whatever it holds, and so restarts the beat: on joining and on a new layout.
  function kick() {
    if (canSend()) {
      var time = now();
      stepPulses(time);
      sendFrame(time, quantise(readControls()), false);
    }
  }

  /* ===== The link ===== */

  var retryTimer = 0;
  var retryMs = RetryMinMs;
  var heardAt = 0;
  var everWelcomed = false;

  function socketUrl() {
    return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + SocketPath;
  }

  function closeSocket() {
    var old = socket;
    socket = null;
    stopFrameTimer();
    resetPulses();
    if (old) {
      old.onopen = old.onmessage = old.onclose = old.onerror = null;
      try {
        old.close();
      } catch (e) { /* already gone */ }
    }
  }

  function clearRetry() {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = 0;
    }
  }

  function connect() {
    clearRetry();
    closeSocket();
    state.link = everWelcomed ? 'lost' : 'connecting';
    heardAt = now();
    var ws;
    try {
      ws = new window.WebSocket(socketUrl());
    } catch (e) {
      retryLater();
      return;
    }
    ws.binaryType = 'arraybuffer';
    socket = ws;
    ws.onopen = function () {
      if (ws !== socket) {
        return;
      }
      heardAt = now();
      sendText({ t: 'hello', v: ProtocolVersion, id: id, name: state.name });
    };
    ws.onmessage = function (event) {
      if (ws !== socket) {
        return;
      }
      heardAt = now();
      if (typeof event.data === 'string') {
        onMessage(event.data);
      }
    };
    ws.onclose = ws.onerror = function () {
      if (ws === socket) {
        dropped();
      }
    };
  }

  function sendText(message) {
    if (socket !== null && socket.readyState === 1) {
      try {
        socket.send(JSON.stringify(message));
      } catch (e) { /* the close event follows */ }
    }
  }

  // The connection is gone (or never came): try again, each time a little later.
  function dropped() {
    closeSocket();
    if (state.screen !== 'play') {
      return;
    }
    state.link = everWelcomed ? 'lost' : 'connecting';
    render();
    retryLater();
  }

  function retryLater() {
    clearRetry();
    retryTimer = setTimeout(function () {
      retryTimer = 0;
      connect();
      render();
    }, retryMs);
    retryMs = Math.min(RetryMaxMs, retryMs * RetryGrowth);
  }

  function reconnectNow() {
    retryMs = RetryMinMs;
    connect();
    render();
  }

  function watchLink() {
    if (state.screen === 'play' && socket !== null && !document.hidden && now() - heardAt > LinkSilenceMs) {
      dropped();
    }
  }

  function onMessage(text) {
    var message;
    try {
      message = JSON.parse(text);
    } catch (e) {
      return;
    }
    if (!message || typeof message !== 'object') {
      return;
    }
    switch (message.t) {
      case 'ping':
        // At once, before anything else: the game times the round trip.
        sendText({ t: 'pong', id: message.id });
        return;
      case 'welcome':
        state.link = 'open';
        everWelcomed = true;
        retryMs = RetryMinMs;
        state.player = typeof message.player === 'number' ? message.player : 0;
        if (typeof message.name === 'string' && message.name) {
          state.name = message.name;
        }
        // The game says again what the player holds; until then, nothing.
        state.item = false;
        state.respawn = false;
        setLayout(message.layout);
        kick();
        break;
      case 'layout':
        if (setLayout(message.layout)) {
          kick();
        }
        break;
      case 'state':
        if (typeof message.item === 'boolean') {
          if (message.item && !state.item) {
            buzz(ItemBuzz, 'item');
          }
          state.item = message.item;
        }
        if (typeof message.respawn === 'boolean') {
          if (message.respawn && !state.respawn) {
            buzz(RespawnBuzz, 'respawn');
          }
          state.respawn = message.respawn;
        }
        break;
      case 'vibrate':
        buzz(cleanPattern(message.pattern), 'game');
        return;
      case 'full':
        // The game closes the connection after this; no reconnecting until the player asks.
        clearRetry();
        closeSocket();
        state.screen = 'full';
        state.link = 'idle';
        dropTouches();
        break;
      default:
        return;
    }
    render();
  }

  // Returns whether the layout changed. Thumbs that are down do not carry over into the new
  // layout: a thumb on the accelerator must not choose a menu entry.
  function setLayout(name) {
    var layout = name === 'drive' ? 'drive' : 'menu';
    if (layout === state.layout) {
      return false;
    }
    dropTouches();
    state.layout = layout;
    return true;
  }

  /* ===== Buzz and sound ===== */

  var audio = null;

  function cleanPattern(pattern) {
    var clean = [];
    if (pattern && typeof pattern.length === 'number') {
      for (var i = 0; i < pattern.length && i < MaxBuzzEntries; i++) {
        var ms = Number(pattern[i]);
        clean.push(ms > 0 ? Math.min(Math.round(ms), MaxBuzzMs) : 0);
      }
    }
    return clean;
  }

  // Vibrates where the phone can; elsewhere (iPhones) plays the voice of that name instead.
  function buzz(pattern, voice) {
    if (!state.feedback) {
      return;
    }
    if (canVibrate) {
      try {
        // Returns false, or throws in old browsers, before the player has touched the page.
        navigator.vibrate(pattern);
      } catch (e) { /* no buzz then */ }
      return;
    }
    if (!audio || audio.state !== 'running') {
      return;
    }
    var at = 0;
    var i;
    if (voice === 'game') {
      for (i = 0; i < pattern.length; i++) {
        if (i % 2 === 0 && pattern[i] > 0) {
          note(GameNoteHz, at, Math.min(pattern[i], GameNoteMaxMs), GameNoteGain);
        }
        at += pattern[i];
      }
      return;
    }
    var notes = Voices[voice] || Voices.tick;
    for (i = 0; i < notes.length; i++) {
      note(notes[i][0], at, notes[i][1], notes[i][2]);
      at += notes[i][1] + VoiceGapMs;
    }
  }

  function note(hertz, afterMs, lengthMs, gain) {
    try {
      var start = audio.currentTime + afterMs / 1000;
      var end = start + lengthMs / 1000;
      var oscillator = audio.createOscillator();
      var volume = audio.createGain();
      oscillator.type = 'sine';
      oscillator.frequency.value = hertz;
      volume.gain.setValueAtTime(0.0001, start);
      volume.gain.linearRampToValueAtTime(gain, start + 0.004);
      volume.gain.exponentialRampToValueAtTime(0.0001, end);
      oscillator.connect(volume);
      volume.connect(audio.destination);
      oscillator.start(start);
      oscillator.stop(end + 0.02);
    } catch (e) { /* no sound then */ }
  }

  // Called from a tap (JOIN first of all): browsers only let sound and buzz start from one.
  function unlockFeedback() {
    if (canVibrate) {
      return;   // the phone buzzes, so the page never needs to make a sound
    }
    try {
      var Context = window.AudioContext || window.webkitAudioContext;
      if (!audio && Context) {
        audio = new Context();
      }
      if (audio && audio.state !== 'running' && audio.resume) {
        var resumed = audio.resume();
        if (resumed && resumed.catch) {
          resumed.catch(noop);
        }
      }
    } catch (e) { /* silent phone */ }
  }

  /* ===== Staying awake, full screen ===== */

  var awake = { started: false, canvas: null, paint: null, flip: false };

  function keepAwake() {
    if (!KeepAwakeVideo) {
      return;
    }
    try {
      var video = el.awake;
      if (!awake.started) {
        var canvas = document.createElement('canvas');
        if (!video || !canvas.captureStream || !canvas.getContext) {
          return;
        }
        canvas.width = 16;
        canvas.height = 16;
        awake.canvas = canvas;
        awake.paint = canvas.getContext('2d');
        repaintAwake();
        var stream = canvas.captureStream(1);
        var sounding = false;
        if (KeepAwakeSoundTrackOnIPhone && isIPhone && state.feedback && audio && audio.createMediaStreamDestination) {
          // Silence, but a sound track all the same.
          var sink = audio.createMediaStreamDestination();
          var quiet = audio.createGain();
          var hum = audio.createOscillator();
          quiet.gain.value = 0;
          hum.connect(quiet);
          quiet.connect(sink);
          hum.start();
          var tracks = sink.stream.getAudioTracks();
          if (tracks.length) {
            stream.addTrack(tracks[0]);
            sounding = true;
          }
        }
        video.muted = !sounding;
        video.srcObject = stream;
        // A canvas stream only has a new picture when the canvas changed.
        setInterval(repaintAwake, 1000);
        awake.started = true;
      }
      if (video.paused) {
        var playing = video.play();
        if (playing && playing.catch) {
          playing.catch(noop);
        }
      }
    } catch (e) { /* the screen may dim; touching it wakes it */ }
  }

  function repaintAwake() {
    awake.flip = !awake.flip;
    awake.paint.fillStyle = awake.flip ? '#0b0f14' : '#0c1015';
    awake.paint.fillRect(0, 0, 16, 16);
  }

  function isFullscreen() {
    return !!(document.fullscreenElement || document.webkitFullscreenElement);
  }

  function canFullscreen() {
    var root = document.documentElement;
    return isAndroid && !!(root.requestFullscreen || root.webkitRequestFullscreen);
  }

  // Android only: iPhones have no full screen for pages, and a desktop browser should stay a window.
  function goFullscreen() {
    if (!canFullscreen()) {
      return;
    }
    try {
      if (isFullscreen()) {
        lockLandscape();
        return;
      }
      var root = document.documentElement;
      var request = root.requestFullscreen || root.webkitRequestFullscreen;
      var entering = request.call(root, { navigationUI: 'hide' });
      if (entering && entering.then) {
        entering.then(lockLandscape, noop);
      } else {
        lockLandscape();
      }
    } catch (e) { /* stays in the browser's own frame */ }
  }

  function lockLandscape() {
    try {
      var orientation = window.screen && window.screen.orientation;
      if (orientation && orientation.lock) {
        var locking = orientation.lock('landscape');
        if (locking && locking.catch) {
          locking.catch(noop);
        }
      }
    } catch (e) { /* the turn-your-phone overlay covers it */ }
  }

  /* ===== Gestures ===== */

  function measureZones() {
    zoneBox.steer = el.steer.getBoundingClientRect();
    zoneBox.pedal = el.pedal.getBoundingClientRect();
    zoneBox.menu = el.menuPad.getBoundingClientRect();
  }

  function removeFrom(list, item) {
    var index = list.indexOf(item);
    if (index >= 0) {
      list.splice(index, 1);
    }
  }

  // Forgets every touch. Thumbs still on the glass do nothing more until they lift and land again.
  function dropTouches() {
    touches = {};
    steerTouches = [];
    pedalTouches = [];
    heldButtons = 0;
  }

  function touchDown(role, pointer, x, y) {
    // Sound and the keep-awake video can stop when the page was in the background; a touch may
    // start them again.
    unlockFeedback();
    if (awake.started && el.awake.paused) {
      keepAwake();
    }
    if (touches[pointer]) {
      touchUp(pointer, x, y, true);
    }
    if (!padLive()) {
      return;
    }
    var inDrive = role === 'steer' || role === 'pedal' || role === 'respawn';
    var inMenu = role === 'menu' || role === 'back';
    if ((inDrive && state.layout !== 'drive') || (inMenu && state.layout !== 'menu')) {
      return;
    }
    measureZones();
    var time = now();
    var touch = { role: role, x0: x, y0: y, x: x, y: y };
    switch (role) {
      case 'steer':
        touch.centre = x;
        steerTouches.push(touch);
        buzz(TickBuzzMs, 'tick');
        break;
      case 'pedal':
        touch.anchor = y;
        touch.braking = false;
        touch.trail = [{ time: time, y: y }];
        touch.flickAfter = 0;
        pedalTouches.push(touch);
        buzz(TickBuzzMs, 'tick');
        break;
      case 'respawn':
        if (state.respawn) {
          pulse(Bit.North);
          state.fx.respawn++;
          buzz(TickBuzzMs, 'tick');
        }
        break;
      case 'menu':
        touch.spent = false;
        break;
      case 'back':
        // Down for as long as the thumb is on it, and never shorter than a pulse.
        heldButtons |= 1 << Bit.East;
        pulse(Bit.East);
        state.fx.back++;
        buzz(TickBuzzMs, 'tick');
        break;
      default:
        break;   // pause and settings act on lifting
    }
    touches[pointer] = touch;
    changed();
  }

  function touchMove(pointer, x, y) {
    var touch = touches[pointer];
    if (!touch || (x === touch.x && y === touch.y)) {
      return;
    }
    switch (touch.role) {
      case 'steer':
        steerMove(touch, x);
        break;
      case 'pedal':
        pedalMove(touch, y, now());
        break;
      case 'menu':
        menuMove(touch, x, y);
        break;
      default:
        break;
    }
    touch.x = x;
    touch.y = y;
    changed();
  }

  function touchUp(pointer, x, y, cancelled) {
    var touch = touches[pointer];
    if (!touch) {
      return;
    }
    delete touches[pointer];
    var still = Math.max(Math.abs(x - touch.x0), Math.abs(y - touch.y0)) < ButtonSlopMm * unit;
    switch (touch.role) {
      case 'steer':
        removeFrom(steerTouches, touch);
        break;
      case 'pedal':
        if (!cancelled) {
          pedalMove(touch, y, now());   // a flick often ends by lifting
        }
        removeFrom(pedalTouches, touch);
        break;
      case 'menu':
        if (!cancelled && !touch.spent) {
          pulse(Bit.South);
          state.fx.tap++;
          state.tapX = x - zoneBox.menu.left;
          state.tapY = y - zoneBox.menu.top;
          buzz(TickBuzzMs, 'tick');
        }
        break;
      case 'back':
        heldButtons &= ~(1 << Bit.East);
        break;
      case 'pause':
        if (!cancelled && still) {
          pulse(Bit.Start);
          state.fx.pause++;
          buzz(TickBuzzMs, 'tick');
        }
        break;
      case 'gear':
        if (!cancelled && still) {
          dropTouches();
          state.settingsOpen = true;
        }
        break;
      default:
        break;
    }
    changed();
  }

  function steerMove(touch, x) {
    var lock = SteerLockMm * unit;
    if (x - touch.centre > lock) {
      touch.centre = x - lock;
    } else if (x - touch.centre < -lock) {
      touch.centre = x + lock;
    }
  }

  function pedalMove(touch, y, time) {
    // Screen y grows downwards. For the flick, only what happens above the starting point counts.
    if (watchFlick(touch, Math.min(y, touch.anchor), time)) {
      pulse(Bit.West);
      state.fx.fire++;
      buzz(FireBuzz, 'fire');
    }
    var below = (y - touch.anchor) / unit;
    if (!touch.braking && below >= BrakeSlideMm) {
      touch.braking = true;
      touch.trail.length = 0;
    }
    if (touch.braking) {
      if (below > BrakeSlideMm) {
        touch.anchor = y - BrakeSlideMm * unit;
      } else if (below <= BrakeSlideMm - BrakeReleaseMm) {
        touch.braking = false;
        touch.trail.length = 0;
        touch.flickAfter = time + FlickAfterBrakeMs;
      }
    } else if (below < 0) {
      touch.anchor = y;
    }
  }

  // Follows the thumb's last moments; true when it has just flicked upwards.
  function watchFlick(touch, y, time) {
    var trail = touch.trail;
    if (touch.braking || time < touch.flickAfter) {
      trail.length = 0;
      return false;
    }
    // A thumb at rest sends nothing, so it was at its last place until about a frame ago.
    var newest = last(trail);
    if (newest && time - newest.time > 34) {
      newest.time = time - 17;
    }
    while (trail.length && time - trail[0].time > FlickWindowMs) {
      trail.shift();
    }
    for (var i = 0; i < trail.length; i++) {
      var travel = (trail[i].y - y) / unit;
      var seconds = Math.max(time - trail[i].time, 8) / 1000;
      if (travel >= FlickMinTravelMm && travel / seconds >= FlickSpeedMmPerS) {
        trail.length = 0;
        touch.flickAfter = time + FlickRearmMs;
        return true;
      }
    }
    trail.push({ time: time, y: y });
    return false;
  }

  function menuMove(touch, x, y) {
    if (touch.spent) {
      return;
    }
    var dx = x - touch.x0;
    var dy = y - touch.y0;
    if (Math.max(Math.abs(dx), Math.abs(dy)) < SwipeMm * unit) {
      return;
    }
    touch.spent = true;
    if (Math.abs(dx) > Math.abs(dy)) {
      pulse(dx < 0 ? Bit.DpadLeft : Bit.DpadRight);
      state.swipeDir = dx < 0 ? 'left' : 'right';
    } else {
      pulse(dy < 0 ? Bit.DpadUp : Bit.DpadDown);
      state.swipeDir = dy < 0 ? 'up' : 'down';
    }
    state.fx.swipe++;
    buzz(TickBuzzMs, 'tick');
  }

  function changed() {
    render();
    pump();
  }

  /* ===== Drawing ===== */

  var shown = {};
  var seenFx = {};
  var flashTimers = {};

  // Runs apply only when the value differs from what the screen already has.
  function put(key, value, apply) {
    if (shown[key] !== value) {
      shown[key] = value;
      apply(value);
    }
  }

  function flag(name, on) {
    put('class.' + name, !!on, function (value) {
      if (value) {
        document.body.classList.add(name);
      } else {
        document.body.classList.remove(name);
      }
    });
  }

  function attribute(name, value) {
    put('attr.' + name, value, function (text) {
      document.body.setAttribute(name, text);
    });
  }

  function place(key, element, x, y) {
    put('at.' + key, Math.round(x) + ',' + Math.round(y), function () {
      var where = 'translate3d(' + Math.round(x) + 'px,' + Math.round(y) + 'px,0)';
      element.style.webkitTransform = where;
      element.style.transform = where;
    });
  }

  function words(key, element, text) {
    put('text.' + key, text, function (value) {
      element.textContent = value;
    });
  }

  // Starts a one-shot animation again from its beginning, and takes its class off when it is over.
  function replay(name, element, before) {
    if (seenFx[name] === state.fx[name]) {
      return;
    }
    seenFx[name] = state.fx[name];
    if (before) {
      before();
    }
    element.classList.remove('flash');
    // Asking for the box lets the browser notice the class went away, or the animation would
    // not start over. (offsetWidth would not do it: the swipe arrow is an svg and has none.)
    element.getBoundingClientRect();
    element.classList.add('flash');
    // Left on, the class would play the animation once more each time its layout comes back on
    // screen, and would keep the respawn bar from pulsing.
    clearTimeout(flashTimers[name]);
    flashTimers[name] = setTimeout(function () {
      element.classList.remove('flash');
    }, FlashMs);
  }

  // The one place that touches the page. Call it after every change of state.
  function render() {
    var drive = driveNow();
    var s = drive.steerTouch;
    var p = drive.pedalTouch;

    attribute('data-screen', state.screen);
    attribute('data-layout', state.layout);
    attribute('data-link', state.screen === 'play' ? state.link : 'idle');

    flag('steering', !!s);
    flag('pedalling', !!p);
    flag('accel', drive.accel);
    flag('brake', drive.brake);
    flag('item', state.item);
    flag('respawn', state.respawn);
    flag('auto', state.autoAccel);
    flag('settings-open', state.settingsOpen);
    flag('can-fullscreen', canFullscreen() && !isFullscreen());
    flag('ios-browser', isIPhone && !navigator.standalone);

    if (s && zoneBox.steer) {
      place('steerMark', el.steerMark, s.centre - zoneBox.steer.left, s.y - zoneBox.steer.top);
      place('steerKnob', el.steerKnob, s.x - s.centre, 0);
    }
    if (p && zoneBox.pedal) {
      place('pedalMark', el.pedalMark, p.x - zoneBox.pedal.left, p.anchor - zoneBox.pedal.top);
      place('pedalKnob', el.pedalKnob, 0, p.y - p.anchor);
    }

    put('held.back', (heldButtons & (1 << Bit.East)) !== 0, function (held) {
      if (held) {
        el.back.classList.add('held');
      } else {
        el.back.classList.remove('held');
      }
    });

    words('tag', el.tag, state.player > 0 ? 'P' + state.player + '  ' + state.name : state.name);
    words('link', el.linkText, state.link === 'lost' ? 'Connection lost. Reconnecting\u2026' : 'Connecting\u2026');

    put('toggle.autoAccel', state.autoAccel, function (on) {
      setToggles('autoAccel', on);
    });
    put('toggle.feedback', state.feedback, function (on) {
      setToggles('feedback', on);
    });

    replay('fire', el.fireFlash);
    replay('respawn', el.respawn);
    replay('pause', el.pause);
    replay('back', el.back);
    replay('swipe', el.swipeAck, function () {
      el.swipeAck.setAttribute('data-dir', state.swipeDir);
    });
    replay('tap', el.tapAck, function () {
      var where = 'translate3d(' + Math.round(state.tapX) + 'px,' + Math.round(state.tapY) + 'px,0)';
      el.tapAck.style.webkitTransform = where;
      el.tapAck.style.transform = where;
    });
  }

  function setToggles(setting, on) {
    var buttons = document.querySelectorAll('[data-setting="' + setting + '"]');
    for (var i = 0; i < buttons.length; i++) {
      buttons[i].setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  }

  /* ===== The buttons outside the pad (ordinary clicks) ===== */

  function join() {
    var name = cleanName(el.name.value);
    el.name.value = name;
    el.name.blur();
    save('name', name);
    state.name = name;
    // This tap is what lets the page buzz, sound, go full screen and play its keep-awake video.
    unlockFeedback();
    buzz(TickBuzzMs, 'tick');
    goFullscreen();
    keepAwake();
    state.screen = 'play';
    state.settingsOpen = false;
    everWelcomed = false;
    dropTouches();
    reconnectNow();
  }

  function leave() {
    clearRetry();
    closeSocket();
    dropTouches();
    state.screen = 'connect';
    state.link = 'idle';
    state.settingsOpen = false;
    state.item = false;
    state.respawn = false;
    render();
  }

  function toggleSetting(setting) {
    state[setting] = !state[setting];
    save(setting, state[setting] ? '1' : '0');
    unlockFeedback();
    changed();
  }

  function refreshSurroundings() {
    var portrait = window.matchMedia ? window.matchMedia('(orientation: portrait)').matches
      : window.innerHeight > window.innerWidth;
    if (portrait && !state.portrait) {
      dropTouches();
    }
    state.portrait = portrait;
    measureZones();
    changed();
  }

  /* ===== Wiring ===== */

  function prevent(event) {
    event.preventDefault();
  }

  function isField(target) {
    return !!target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA');
  }

  // Sends an element's touches to the gesture code under the given role. Each finger is its own
  // pointer, captured by the element it landed on, so it keeps its role wherever it slides.
  function bind(element, role) {
    if (window.PointerEvent) {
      element.addEventListener('pointerdown', function (event) {
        if (event.pointerType === 'mouse' && event.button !== 0) {
          return;
        }
        event.preventDefault();
        try {
          element.setPointerCapture(event.pointerId);
        } catch (e) { /* touch pointers are captured anyway */ }
        touchDown(role, event.pointerId, event.clientX, event.clientY);
      });
      element.addEventListener('pointermove', function (event) {
        touchMove(event.pointerId, event.clientX, event.clientY);
      });
      element.addEventListener('pointerup', function (event) {
        touchUp(event.pointerId, event.clientX, event.clientY, false);
      });
      element.addEventListener('pointercancel', function (event) {
        touchUp(event.pointerId, event.clientX, event.clientY, true);
      });
      // Comes after every pointerup too, where it finds the touch already gone.
      element.addEventListener('lostpointercapture', function (event) {
        touchUp(event.pointerId, event.clientX, event.clientY, true);
      });
      return;
    }
    // Before iOS 13 there are only touch events; a touch stays with the element it started on.
    var each = function (event, handle) {
      event.preventDefault();
      for (var i = 0; i < event.changedTouches.length; i++) {
        var finger = event.changedTouches[i];
        handle('t' + finger.identifier, finger.clientX, finger.clientY);
      }
    };
    var active = { passive: false };
    element.addEventListener('touchstart', function (event) {
      each(event, function (pointer, x, y) {
        touchDown(role, pointer, x, y);
      });
    }, active);
    element.addEventListener('touchmove', function (event) {
      each(event, touchMove);
    }, active);
    element.addEventListener('touchend', function (event) {
      each(event, function (pointer, x, y) {
        touchUp(pointer, x, y, false);
      });
    }, active);
    element.addEventListener('touchcancel', function (event) {
      each(event, function (pointer, x, y) {
        touchUp(pointer, x, y, true);
      });
    }, active);
  }

  function onClick(elementId, action) {
    byId(elementId).addEventListener('click', function (event) {
      event.preventDefault();
      action();
    });
  }

  function start() {
    var names = ['awake', 'name', 'pad', 'steer', 'pedal', 'respawn', 'menuPad', 'back', 'pause', 'gear', 'tag',
      'steerMark', 'steerKnob', 'pedalMark', 'pedalKnob', 'fireFlash', 'swipeAck', 'tapAck', 'linkText'];
    for (var i = 0; i < names.length; i++) {
      el[names[i]] = byId(names[i]);
    }
    for (var effect in state.fx) {
      if (Object.prototype.hasOwnProperty.call(state.fx, effect)) {
        seenFx[effect] = state.fx[effect];
      }
    }

    id = phoneId();
    state.name = cleanName(load('name', DefaultName));
    el.name.value = state.name;

    // Pixels per millimetre of thumb travel, from what the browser makes of a CSS millimetre.
    try {
      var probe = document.createElement('div');
      probe.style.cssText = 'position:absolute;left:0;top:0;width:100mm;height:1px;visibility:hidden';
      document.body.appendChild(probe);
      var width = probe.getBoundingClientRect().width;
      document.body.removeChild(probe);
      unit = (width > 0 ? width / 100 : FallbackPxPerCssMm) * CssMmPerThumbMm;
    } catch (e) { /* keeps the fallback */ }
    document.documentElement.style.setProperty('--lock', (SteerLockMm * unit).toFixed(1) + 'px');
    document.documentElement.style.setProperty('--brake', (BrakeSlideMm * unit).toFixed(1) + 'px');

    bind(el.steer, 'steer');
    bind(el.pedal, 'pedal');
    bind(el.respawn, 'respawn');
    bind(el.menuPad, 'menu');
    bind(el.back, 'back');
    bind(el.pause, 'pause');
    bind(el.gear, 'gear');

    byId('joinForm').addEventListener('submit', function (event) {
      event.preventDefault();
      join();
    });
    onClick('settingsDone', function () {
      state.settingsOpen = false;
      changed();
    });
    onClick('fullscreen', goFullscreen);
    onClick('leave', leave);
    onClick('linkLeave', leave);
    onClick('fullLeave', leave);
    onClick('retry', function () {
      state.screen = 'play';
      everWelcomed = false;
      reconnectNow();
    });
    var toggles = document.querySelectorAll('[data-setting]');
    var listen = function (button) {
      button.addEventListener('click', function (event) {
        event.preventDefault();
        toggleSetting(button.getAttribute('data-setting'));
      });
    };
    for (i = 0; i < toggles.length; i++) {
      listen(toggles[i]);
    }

    // The page must never scroll, zoom, select text or open a menu under the player's thumbs.
    var active = { passive: false };
    el.pad.addEventListener('touchstart', prevent, active);
    document.addEventListener('touchmove', function (event) {
      if (state.screen === 'play' || event.touches.length > 1) {
        event.preventDefault();
      }
    }, active);
    document.addEventListener('gesturestart', prevent);
    document.addEventListener('gesturechange', prevent);
    document.addEventListener('dblclick', prevent);
    document.addEventListener('dragstart', prevent);
    document.addEventListener('contextmenu', function (event) {
      if (!isField(event.target)) {
        event.preventDefault();
      }
    });
    document.addEventListener('selectstart', function (event) {
      if (!isField(event.target)) {
        event.preventDefault();
      }
    });

    if (window.matchMedia) {
      var sideways = window.matchMedia('(orientation: portrait)');
      if (sideways.addEventListener) {
        sideways.addEventListener('change', refreshSurroundings);
      } else if (sideways.addListener) {
        sideways.addListener(refreshSurroundings);   // Safari before 14
      }
    }
    window.addEventListener('resize', refreshSurroundings);
    window.addEventListener('orientationchange', refreshSurroundings);
    document.addEventListener('fullscreenchange', refreshSurroundings);
    document.addEventListener('webkitfullscreenchange', refreshSurroundings);
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) {
        dropTouches();
        changed();   // one last frame with everything let go, if the socket still takes it
        return;
      }
      heardAt = now();
      if (state.screen === 'play' && socket === null) {
        reconnectNow();
      }
      changed();
    });
    window.addEventListener('online', function () {
      if (state.screen === 'play' && socket === null) {
        reconnectNow();
      }
    });
    window.addEventListener('pagehide', function () {
      clearRetry();
      closeSocket();
    });
    // A page brought back from the browser's back-forward cache has no socket any more.
    window.addEventListener('pageshow', function (event) {
      if (event.persisted && state.screen === 'play' && socket === null) {
        reconnectNow();
      }
    });
    setInterval(watchLink, 1000);

    refreshSurroundings();
  }

  // For selftest.html; the page itself uses none of it.
  window.RacetasticController = {
    Bit: Bit,
    encodeFrame: encodeFrame,
    quantise: quantise,
    shapeSteer: shapeSteer,
    cleanName: cleanName,
    tuning: function () {
      return {
        pxPerMm: unit,
        steerLockMm: SteerLockMm,
        steerDeadZone: SteerDeadZone,
        brakeSlideMm: BrakeSlideMm,
        brakeReleaseMm: BrakeReleaseMm,
        flickSpeedMmPerS: FlickSpeedMmPerS,
        flickMinTravelMm: FlickMinTravelMm,
        swipeMm: SwipeMm,
        pulseFrames: PulseFrames,
        retryMinMs: RetryMinMs,
        retryMaxMs: RetryMaxMs,
        linkSilenceMs: LinkSilenceMs
      };
    }
  };

  start();
})();
