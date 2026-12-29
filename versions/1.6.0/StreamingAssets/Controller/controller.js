/*
 * Racetastic phone controller.
 *
 * The phone is a gamepad for the game that serves this page: it opens a WebSocket to /ws on the
 * same address, says hello, and then sends the whole state of its controls in small binary
 * frames. The protocol and the controls are described in Docs/Plans/phone-controller.md; the
 * game's server is written from the same document, so the constants below must not drift.
 *
 * The page is served over plain http, and on the same port over https with the game's own
 * certificate. Players start on http, which warns of nothing, so the page uses no service worker,
 * wake lock or crypto.randomUUID. Only tilt steering needs the secure page, as browsers keep the
 * motion sensors from any other. Written as ES5 so that old iPhones run it.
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
  //  12 u8  left trigger (handbrake)  13 u8  right trigger (accelerate)
  var InputFrameType = 1;
  var InputFrameBytes = 14;
  var StickMax = 127;
  var TriggerMax = 255;

  // Button bits in the frame's button word.
  var Bit = {
    South: 0,          // A: choose
    East: 1,           // B: back
    West: 2,           // X: fire the pickup ahead
    North: 3,          // Y: respawn
    Start: 4,          // pause
    Select: 5,
    DpadUp: 6,
    DpadDown: 7,
    DpadLeft: 8,
    DpadRight: 9,
    LeftShoulder: 10,  // fire the pickup backwards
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
  // Below 1 a little steering does more than its share: a quarter of the way gives 28 %. Above 1 it does less.
  var SteerExponent = 0.8;
  // The handbrake on the steering thumb (two thumbs without auto-accelerate): sliding this far down from
  // where the thumb landed pulls it. Sliding up moves that starting point up with the thumb, and sliding
  // further down drags it along, so the handbrake is always this far below the highest point and lets go
  // after BrakeReleaseMm back up.
  var BrakeSlideMm = 8;
  var BrakeReleaseMm = 3;
  // Fire: the right thumb slides at least this far up (ahead) or down (backwards) within this time, and
  // more up or down than sideways. A thumb that rests and slowly drifts never gets there.
  var FireSlideMm = 6;
  var FireWindowMs = 220;
  // After firing, the thumb must lie still for this long, or lift, before it can fire again. So going back
  // to where it was does not fire the other way. Still is: within this distance.
  var FireRestMs = 200;
  var StillMm = 1.5;
  // The right thumb as the handbrake (auto-accelerate): with a pickup in hand the brake waits this long, to
  // see whether the thumb lies still or is on its way to fire, which should not brake. Without one it does
  // not wait.
  var BrakeWaitMs = 90;
  // Menu: moving this far is a swipe (one step per touch); lifting before that is a tap.
  var SwipeMm = 6;
  // The corner buttons act on lifting the thumb, and only if it has not wandered further than this.
  var ButtonSlopMm = 8;
  // A thumb on the picker's grid taps one only if it never moved further than this; else it scrolls.
  var TileSlopMm = 2.5;
  // Landing on the grid this soon after it last moved stops it, and taps nothing.
  var GridRestMs = 120;
  // This much of the row above and below the one in view stays on screen.
  var GridMarginPx = 22;
  // The outer parts of the big picture, where the arrows are: a tap there steps one along.
  var ArrowWidth = 0.28;

  // CSS says 96 px per inch (3.78 px per mm), and the page measures that from a 100mm box. A
  // phone, though, lays a page out at about 160 px per real inch (iPhones 152 to 163, Android
  // about 160), so a real millimetre under the thumb is about this many CSS millimetres. Set it
  // to 1 to have every distance above in plain CSS millimetres.
  var CssMmPerThumbMm = 1.64;
  var FallbackPxPerCssMm = 96 / 25.4;

  /* ===== The control methods ===== */

  // What the controller menu offers. Each is one way to give the same steering, pedals and fire. Who holds
  // the accelerator changes with auto-accelerate, and so do the words.
  var SlideTip = ' Steer with the handbrake on to slide round a tight turn. Keep holding it to back up.';
  var Methods = {
    thumbs: {
      name: 'Two thumbs',
      auto: 'Left thumb slides to steer. Right thumb: hold for the handbrake, slide up to fire ahead, down to fire backwards.' + SlideTip,
      manual: 'Left thumb slides to steer, and down for the handbrake. Right thumb: hold to drive, slide up to fire ahead, down to fire backwards.' + SlideTip
    },
    tilt: {
      name: 'Tilt',
      auto: 'Turn the phone like a wheel. Right thumb: hold for the handbrake, slide up to fire ahead, down to fire backwards.' + SlideTip,
      manual: 'Turn the phone like a wheel. Left thumb is the handbrake, right thumb drives: slide it up to fire ahead, down to fire backwards.' + SlideTip
    },
    buttons: {
      name: 'Buttons',
      auto: 'Hold an arrow on the left half to steer. On the right: the handbrake, and along the top fire backwards and ahead.' + SlideTip,
      manual: 'Hold an arrow on the left half to steer. On the right: handbrake and go, and along the top fire backwards and ahead.' + SlideTip
    }
  };
  var DefaultMethod = 'thumbs';
  // How sharply steering answers: the thumb travel, tilt and time to full lock are divided by this.
  var Sensitivities = { low: 0.7, normal: 1, high: 1.45 };

  // Tilt: full lock with the phone turned this far from level.
  var TiltLockDeg = 28;
  // Shaking hands and bumps are smoothed over about this long; longer feels sluggish.
  var TiltSmoothMs = 50;
  // The player's own idea of level may be off by at most this much.
  var TiltMaxCentreDeg = 40;
  // No reading this long after asking means that there will be none.
  var TiltPatienceMs = 2000;

  // Buttons: a press starts at this much steering and reaches full lock after this long, so that a
  // tap is a small correction. Letting go, or changing sides, goes faster.
  var ButtonSteerStart = 0.35;
  var ButtonSteerMs = 220;
  var ButtonCentreMs = 90;
  // The right half: this much of its height, from the top, fires; of its width, from the left, is the
  // handbrake, and above that fires backwards. With auto-accelerate the handbrake has the whole width.
  var ButtonFireHeight = 0.36;
  var ButtonBrakeWidth = 0.4;

  /* ===== The picker's pictures ===== */

  // Few at a time: the game's little server has all the phones to serve, and their controls go first.
  var MaxPictureLoads = 2;
  var PictureTimeoutMs = 10000;
  // The game makes the pictures in its menus, one after the other, so one may not be there yet. Then
  // that one is asked for again, each time a little later, with a short pause after every miss.
  var PictureRetryMinMs = 1000;
  var PictureRetryMaxMs = 6000;
  var PictureRetryGrowth = 1.5;
  // A car in a newly chosen paint is made at once, so it is asked for again sooner.
  var PaintedRetryMinMs = 200;
  var PictureMissPauseMs = 250;
  // A car's ratings go from 1 to this; 0 is unknown.
  var MaxRating = 5;
  var MaxLaps = 99;

  /* ===== Feedback ===== */

  // A phone's motor needs a few hundredths of a second to get going, so much less than 40 ms is not felt.
  var TickBuzzMs = 40;
  var FireBuzz = [70];
  var ItemBuzz = [70, 60, 70];
  var RespawnBuzz = [90, 70, 90];
  // Played as the handbrake comes on, so that the thumb knows without a look.
  var HandbrakeBuzz = [45, 40, 45];
  // Played when buzz and sound are switched on, to try them: the game's own for a hit.
  var TryBuzz = [400];
  // Chrome on Android 13 and later takes a pulse of up to a second for touch feedback, and drops it on a
  // phone where that is switched off; a longer one always plays. So a single pulse from the game starts
  // out this long, and a tiny one that takes its place ends it in time. Where touch feedback is off the
  // tiny one is dropped, and the long one runs out.
  var SureBuzzMs = 1010;
  var MaxBuzzEntries = 16;
  var MaxBuzzMs = 5000;
  // Sounds for phones that cannot vibrate: [frequency Hz, length ms, loudness 0..1] in turn.
  var Voices = {
    tick: [[900, 16, 0.035]],
    fire: [[1400, 50, 0.06]],
    item: [[880, 60, 0.06], [1320, 90, 0.06]],
    respawn: [[660, 90, 0.06], [660, 90, 0.06]],
    handbrake: [[520, 40, 0.06], [390, 60, 0.06]]
  };
  var VoiceGapMs = 30;
  // The game's own buzzes become a thump per "on" time: a note that falls from the first to the second
  // pitch. A phone's speaker gives next to nothing below about 160 Hz.
  var ThumpFromHz = 420;
  var ThumpToHz = 160;
  var ThumpMaxMs = 450;
  var ThumpGain = 0.7;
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

  // How far the phone is turned like a steering wheel, in degrees, right positive, from gravity as
  // the phone measures it (x to the right and y to the top of the phone held upright, pointing up
  // when at rest) and how far its screen is turned. Measured as the slope of the screen's long
  // side, so it works with the phone upright, lying flat and anything between.
  function tiltDegrees(gravity, screenAngle) {
    var size = Math.sqrt(gravity.x * gravity.x + gravity.y * gravity.y + gravity.z * gravity.z);
    if (!(size > 0)) {
      return 0;
    }
    var right;   // gravity along the screen's right-hand side
    switch (((Math.round(screenAngle) % 360) + 360) % 360) {
      case 90: right = -gravity.y; break;
      case 180: right = -gravity.x; break;
      case 270: right = gravity.y; break;
      default: right = gravity.x; break;
    }
    return -Math.asin(clamp(right / size, -1, 1)) * 180 / Math.PI;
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
  // that is steeper near the centre.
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
  // Firefox on Android has the function, and answers that it worked, but never vibrates.
  var canVibrate = typeof navigator.vibrate === 'function' && !/Firefox/.test(userAgent);

  function choice(options, value, fallback) {
    return Object.prototype.hasOwnProperty.call(options, value) ? value : fallback;
  }

  // Auto-accelerate used to be off unless chosen, and a phone may remember that "off" without its player
  // ever having touched the switch. So each phone starts over once with it on.
  if (load('controls', '1') !== '2') {
    save('controls', '2');
    save('autoAccel', '1');
  }

  var state = {
    screen: 'connect',      // 'connect', 'play' or 'full'
    link: 'idle',           // 'idle', 'connecting' (never joined yet), 'open' or 'lost'
    layout: 'menu',         // 'menu', 'drive', 'cars' or 'tracks', as the game last asked
    player: 0,              // from 1, as the TV lists this player; 0 while not in the game
    name: DefaultName,
    item: false,            // the player holds a pickup
    respawn: false,         // the game offers a respawn
    // What the player chooses from; see newList.
    cars: newList('cars'),
    tracks: newList('tracks'),
    pickNo: 0,              // how many picks were sent on this connection, of both lists together
    autoAccel: load('autoAccel', '1') === '1',
    feedback: load('feedback', '1') !== '0',
    method: DefaultMethod,  // the control method chosen; see method() for the one in use
    sensitivity: choice(Sensitivities, load('sensitivity', 'normal'), 'normal'),
    // Whether the browser gives this page the motion sensors at all.
    secure: typeof window.isSecureContext === 'boolean' ? window.isSecureContext : location.protocol === 'https:',
    askSecure: false,       // the player wants tilt, and must first go to the secure page
    tiltBefore: false,      // on the plain page: this phone has steered by tilt before
    motion: 'off',          // 'off', 'waiting' (for a first reading), 'live', 'refused' or 'none'
    failures: 0,            // connections in a row that never got to a welcome
    settingsOpen: false,
    portrait: false,
    // Counters: render() replays an effect when its counter moved.
    fx: { fire: 0, respawn: 0, pause: 0, back: 0, tap: 0, swipe: 0, choose: 0, step: 0 },
    swipeDir: 'up',
    fireDir: 'ahead',       // or 'behind'
    stepDir: 'right',       // the side from which the new one in view comes in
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
  var zoneBox = { steer: null, pedal: null, menu: null, view: null };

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

  /* ===== Tilt ===== */

  var tilt = { x: 0, y: 0, z: 0, at: 0, degrees: 0, centre: 0, timer: 0 };

  function screenAngle() {
    // The older property where there is one: phones have it, and it has always meant the same.
    if (typeof window.orientation === 'number') {
      return window.orientation;
    }
    var orientation = window.screen && window.screen.orientation;
    return orientation && typeof orientation.angle === 'number' ? orientation.angle : 0;
  }

  function onMotion(event) {
    var g = event.accelerationIncludingGravity;
    if (!g || typeof g.x !== 'number' || typeof g.y !== 'number' || typeof g.z !== 'number') {
      return;   // a device without the sensor sends one empty reading
    }
    var time = now();
    var sign = isIPhone ? -1 : 1;   // iPhones have every axis the other way round
    var first = state.motion !== 'live';
    var share = first ? 1 : 1 - Math.exp(-(time - tilt.at) / TiltSmoothMs);
    tilt.at = time;
    tilt.x += (sign * g.x - tilt.x) * share;
    tilt.y += (sign * g.y - tilt.y) * share;
    tilt.z += (sign * g.z - tilt.z) * share;
    tilt.degrees = tiltDegrees(tilt, screenAngle());
    if (first) {
      clearTimeout(tilt.timer);
      dropTouches();   // the halves of the screen change their meaning now
      state.motion = 'live';
      changed();
      return;
    }
    // Only drawn: the steady beat of frames, 60 a second, carries it to the game.
    render();
  }

  function noMotion(why) {
    if (state.motion === 'waiting') {
      stopMotion();
      state.motion = why;
      render();
    }
  }

  function stopMotion() {
    clearTimeout(tilt.timer);
    window.removeEventListener('devicemotion', onMotion);
    state.motion = 'off';
  }

  // Must be called from a tap: an iPhone asks the player for permission, and only then.
  function startMotion() {
    if (state.motion === 'live' || state.motion === 'waiting') {
      return;
    }
    state.motion = 'waiting';
    var listen = function () {
      if (state.motion === 'waiting') {
        window.addEventListener('devicemotion', onMotion);
        clearTimeout(tilt.timer);
        tilt.timer = setTimeout(function () {
          noMotion('none');
        }, TiltPatienceMs);
      }
    };
    var refused = function () {
      noMotion('refused');
    };
    var Motion = window.DeviceMotionEvent;
    if (Motion && typeof Motion.requestPermission === 'function') {
      try {
        Motion.requestPermission().then(function (answer) {
          if (answer === 'granted') {
            listen();
          } else {
            refused();
          }
        }, refused);
      } catch (e) {
        refused();
      }
      return;
    }
    listen();
  }

  function tiltSteer() {
    return shapeSteer((tilt.degrees - tilt.centre) * Sensitivities[state.sensitivity] / TiltLockDeg);
  }

  /* ===== Reading the controls ===== */

  function last(list) {
    return list.length ? list[list.length - 1] : null;
  }

  // The control method in use. Without motion readings tilt would leave the player unable to
  // steer, so until they come (and if they never do) the two thumbs steer.
  function method() {
    return state.method === 'tilt' && state.motion !== 'live' ? 'thumbs' : state.method;
  }

  function steerLockPx() {
    return SteerLockMm * unit / Sensitivities[state.sensitivity];
  }

  // The steering of the buttons method, moving towards the button that is held (-1, 0 or 1).
  var buttonSteer = { value: 0, at: 0 };

  function stepButtonSteer(target, time) {
    var passed = time - buttonSteer.at;
    buttonSteer.at = time;
    var value = buttonSteer.value;
    if (target !== 0 && value * target < ButtonSteerStart) {
      value = target * ButtonSteerStart;   // a new press, or the other side
    } else if (target !== 0) {
      var rise = (1 - ButtonSteerStart) * passed * Sensitivities[state.sensitivity] / ButtonSteerMs;
      value = target * Math.min(1, Math.abs(value) + rise);
    } else {
      value = (value < 0 ? -1 : 1) * Math.max(0, Math.abs(value) - passed / ButtonCentreMs);
    }
    buttonSteer.value = value;
    return value;
  }

  // The pedal touch in charge: the newest, but a thumb on the fire button only when it is the only one.
  function newestPedal() {
    for (var i = pedalTouches.length - 1; i >= 0; i--) {
      if (!pedalTouches[i].firing) {
        return pedalTouches[i];
      }
    }
    return last(pedalTouches);
  }

  // Whether the right thumb is the handbrake: with two thumbs and with tilt, when the kart accelerates by
  // itself. The buttons have a place of their own for it.
  function rightBrakes() {
    return state.autoAccel && method() !== 'buttons';
  }

  // Whether the steering thumb pulls the handbrake, by sliding down: the right one holds the accelerator.
  function leftPulls() {
    return !state.autoAccel && method() === 'thumbs';
  }

  // Pulls the handbrake under a right thumb that holds. One that fired is no brake until it lifts.
  function holdPedal(touch, time) {
    if (!rightBrakes() || touch.braking || touch.fired) {
      return;
    }
    var held = time - touch.time;
    var still = Math.abs(touch.y - touch.y0) <= StillMm * unit;
    touch.braking = !state.item || held >= FireWindowMs || (still && held >= BrakeWaitMs);
  }

  // The pads only count while the controller is up, held sideways and nothing covers it.
  function padLive() {
    return state.screen === 'play' && !state.portrait && !state.settingsOpen && !document.hidden;
  }

  // What the drive layout asks for right now: the touches in charge, steering -1..1 and the pedals.
  function driveNow() {
    var result = { steerTouch: null, pedalTouch: null, steer: 0, side: 0, accel: false, brake: false };
    if (!padLive() || state.layout !== 'drive') {
      buttonSteer.value = 0;
      return result;
    }
    var s = last(steerTouches);
    var p = newestPedal();
    result.steerTouch = s;
    result.pedalTouch = p;
    if (p) {
      holdPedal(p, now());
    }
    result.brake = !!((p && p.braking) || (s && s.braking));
    switch (method()) {
      case 'tilt':
        result.steer = tiltSteer();
        // The right thumb holds the accelerator, so the left half is the handbrake.
        result.brake = result.brake || (!!s && !state.autoAccel);
        break;
      case 'buttons':
        // Which button is under the thumb now, so that it can roll from one to the other.
        if (s && zoneBox.steer) {
          result.side = s.x < zoneBox.steer.left + zoneBox.steer.width / 2 ? -1 : 1;
        }
        result.steer = stepButtonSteer(result.side, now());
        break;
      default:
        if (s) {
          result.steer = shapeSteer((s.x - s.centre) / steerLockPx());
        }
        break;
    }
    // A thumb on the fire button counts as driving: it came from the accelerator and goes back there.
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
    state.failures++;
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
        state.failures = 0;
        retryMs = RetryMinMs;
        state.player = typeof message.player === 'number' ? message.player : 0;
        if (typeof message.name === 'string' && message.name) {
          state.name = message.name;
        }
        // The game says again what the player holds; until then, nothing.
        state.item = false;
        state.respawn = false;
        state.pickNo = 0;
        state.cars.round = state.tracks.round = 0;
        state.cars.pickNo = state.tracks.pickNo = 0;
        state.tracks.votes = [];
        state.tracks.winner = -1;
        setLayout(message.layout);
        kick();
        break;
      case 'player':
        if (typeof message.player === 'number') {
          state.player = message.player;
        }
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
      case 'cars':
        setItems(state.cars, message.cars);
        break;
      case 'tracks':
        setItems(state.tracks, message.tracks);
        break;
      case 'votes':
        takeVotes(message);
        break;
      case 'pick':
        takePick(message);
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
    var layout = name === 'drive' || name === 'cars' || name === 'tracks' ? name : 'menu';
    if (layout === state.layout) {
      return false;
    }
    dropTouches();
    state.layout = layout;
    gridMoves++;
    return true;
  }

  /* ===== Choosing from a list: a car, or the track to vote for =====
     One picker for both: the one in view on the left, all of them in a grid on the right. The phone
     shows what it holds and tells the game of every change at once, without waiting for an answer. What
     the game says is the truth, and is taken over whatever the phone showed. */

  var pictureLoads = 0;     // being fetched now, or pausing after a miss
  var pictureTimer = 0;
  var paintedView = '';     // the car whose painted picture is the big one, by its plain picture's address
  var gridMoves = 0;        // counts the times the one in view must be drawn, and brought on screen, again

  // A list of what the player chooses from, and all that belongs to it. Its name is that of the layout
  // that shows it, and of the messages about it.
  function newList(name) {
    return {
      name: name,
      items: [],            // what there is to choose from, as cleanItem gives them
      index: 0,             // the one in view
      ready: false,         // the player has chosen it, or voted for it
      round: 0,             // which selection this is, as the game counts them; 0 until it says
      pickNo: 0,            // the number of the newest pick sent from this list on this connection
      tuning: 0,            // only present when this host supports player tuning
      paint: null,
      editing: false,
      votes: [],            // how many players voted for each; the game counts them for tracks only
      winner: -1,           // the one that won the vote, while the game shows it
      grid: null,           // the element that scrolls
      tiles: [],            // the grid's elements, one per item
      movedAt: -1e9,        // when the grid last scrolled
      pictures: {}          // by address: { url (an object URL), loading, waitMs, after, dropped }
    };
  }

  // The list on screen; null in the other layouts.
  function shownList() {
    return state.layout === 'cars' ? state.cars : state.layout === 'tracks' ? state.tracks : null;
  }

  function hasWinner(list) {
    return !!list && list.winner >= 0;
  }

  // The one in the big picture: the winner once there is one, whatever the player had in view.
  function inView(list) {
    return hasWinner(list) ? list.winner : list.index;
  }

  function cleanItem(raw) {
    var item = raw || {};
    var whole = function (value, most) {
      return clamp(Math.round(Number(value)) || 0, 0, most);
    };
    return {
      name: typeof item.n === 'string' ? item.n : '',
      picture: typeof item.p === 'string' ? item.p : '',
      speed: whole(item.s, MaxRating),
      acceleration: whole(item.a, MaxRating),
      handling: whole(item.h, MaxRating),
      laps: whole(item.l, MaxLaps)
    };
  }

  function setItems(list, raw) {
    var items = [];
    var i;
    if (raw && typeof raw.length === 'number') {
      for (i = 0; i < raw.length; i++) {
        items.push(cleanItem(raw[i]));   // a broken one keeps its place, as the game counts by it
      }
    }
    // The game says them again after every reconnecting: then the grid stays as the player scrolled it.
    if (JSON.stringify(items) === JSON.stringify(list.items)) {
      return;
    }
    if (list === shownList()) {
      dropTouches();
    }
    list.items = items;
    list.round = 0;   // the game says next which of these the player holds
    list.index = clamp(list.index, 0, Math.max(0, items.length - 1));
    list.votes = [];
    list.winner = -1;

    var kept = {};
    for (i = 0; i < items.length; i++) {
      var address = items[i].picture;
      if (address && !kept[address]) {
        kept[address] = list.pictures[address] || newPicture(PictureRetryMinMs);
      }
    }
    if (list === shownList()) {
      paintedView = '';
    }
    for (var old in list.pictures) {
      if (Object.prototype.hasOwnProperty.call(list.pictures, old) && !kept[old]) {
        list.pictures[old].dropped = true;
        if (list.pictures[old].url) {
          window.URL.revokeObjectURL(list.pictures[old].url);
        }
      }
    }
    list.pictures = kept;

    list.tiles = [];
    list.grid.textContent = '';
    for (i = 0; i < items.length; i++) {
      var tile = document.createElement('div');
      tile.className = 'choice';
      tile.setAttribute('data-index', i);
      tile.setAttribute('role', 'button');
      tile.setAttribute('aria-label', items[i].name);
      var image = document.createElement('img');
      image.alt = '';
      image.draggable = false;
      var name = document.createElement('span');
      name.textContent = items[i].name;
      var badge = el.pickVotes.cloneNode(true);
      badge.removeAttribute('id');
      tile.appendChild(image);
      tile.appendChild(name);
      tile.appendChild(badge);
      list.grid.appendChild(tile);
      list.tiles.push(tile);
      showPicture(list, i, tile, image);
    }
    gridMoves++;
  }

  function takePick(message) {
    var list = message.of === 'cars' ? state.cars : message.of === 'tracks' ? state.tracks : null;
    if (!list || typeof message.round !== 'number' || typeof message.index !== 'number' ||
        typeof message.ready !== 'boolean') {
      return;
    }
    // Said before the game had heard the newest pick from this list, which crossed it on the way. The
    // game answers that pick too if it does not take it, so going back now would only make the screen jump.
    if (message.round === list.round && message.n < list.pickNo) {
      return;
    }
    if (message.round !== list.round) {
      list.editing = false;
      list.votes = [];   // those were of another round; the game says the new ones after this
      list.winner = -1;
    }
    list.round = message.round;
    list.index = clamp(Math.round(message.index), 0, Math.max(0, list.items.length - 1));
    list.ready = message.ready;
    if (list === state.cars) {
      list.tuning = message.tune || 0;
      list.paint = typeof message.paint === 'number' ? message.paint : null;
      if (list.ready) list.editing = false;
    }
  }

  // How the vote for the track stands.
  function takeVotes(message) {
    var list = state.tracks;
    var votes = [];
    if (message.votes && typeof message.votes.length === 'number') {
      for (var i = 0; i < list.items.length; i++) {
        votes.push(Math.max(0, Math.round(Number(message.votes[i])) || 0));
      }
    }
    var winner = typeof message.winner === 'number' && list.items[message.winner] ? message.winner : -1;
    if (winner !== list.winner && list === shownList()) {
      dropTouches();   // the buttons go, or come back, under the thumbs
    }
    list.votes = votes;
    list.winner = winner;
  }

  // The player's own doing. Returns whether it counted: cut off from the game, before the game has said
  // which round this is, or once a winner is there, nothing does.
  function choose(list, index, ready) {
    if (!canSend() || list.round === 0 || !list.items[index] || hasWinner(list)) {
      return false;
    }
    list.index = index;
    list.ready = ready;
    list.pickNo = ++state.pickNo;
    var pick = { t: 'pick', of: list.name, round: list.round, index: index, ready: ready, n: list.pickNo };
    if (list.tuning) pick.tune = list.tuning;
    if (list.paint != null) pick.paint = list.paint;
    if (ready) list.editing = false;
    sendText(pick);
    buzz(TickBuzzMs, 'tick');
    return true;
  }

  // From is the side the new one comes in from.
  function bringIntoView(list, index, from) {
    if (!list.ready && choose(list, index, false)) {
      state.stepDir = from;
      state.fx.step++;
    }
  }

  function stepPick(direction) {
    var list = shownList();
    var count = list.items.length;
    if (count > 1) {
      bringIntoView(list, (list.index + direction + count) % count, direction > 0 ? 'right' : 'left');
    }
  }

  // Which one's tile this element is, or is in; -1 for the space between the tiles.
  function tileOf(list, element) {
    while (element && element !== list.grid) {
      var index = element.getAttribute('data-index');
      if (index !== null) {
        return Number(index);
      }
      element = element.parentNode;
    }
    return -1;
  }

  // Whether a finger on this element may scroll the grid. While the winner is shown nothing scrolls.
  // Native tuning buttons need the click generated after touchend. Cancelling
  // touchstart on their parent suppresses that click on phones.
  function nativePickerTouch(element) {
    if (element === byId('tune') || byId('tuning').contains(element)) return true;
    var list = shownList();
    return !!list && !hasWinner(list) && list.grid.contains(element);
  }

  // Shows an item's picture if it has come; until then the holder shows a plain drawing.
  function showPicture(list, index, holder, image) {
    var item = list.items[index];
    var picture = item && list.pictures[item.picture];
    if (picture && picture.url) {
      image.src = picture.url;
      holder.classList.add('pictured');
    } else {
      holder.classList.remove('pictured');
      image.removeAttribute('src');
    }
  }

  function newPicture(waitMs) {
    return { url: '', loading: false, waitMs: waitMs, after: 0, dropped: false };
  }

  // Where the car in view is in the player's own paint: cars/3f9a-0.png in paint 5 is cars/3f9a-0-5.png.
  // Empty for a track, and when the game knows no paints.
  function paintedAddress(list) {
    var item = list.items[inView(list)];
    return item && item.picture && list.paint != null ? item.picture.replace(/\.png$/, '-' + list.paint + '.png') : '';
  }

  // The big picture. While a car's new paint is being made it stays in the paint it had; a car that
  // has just come into view is shown as the grid has it until then.
  function showView(list) {
    var index = inView(list);
    var plain = list.items[index] ? list.items[index].picture : '';
    var painted = list.pictures[paintedAddress(list)];
    if (painted && painted.url) {
      el.pickPicture.src = painted.url;
      el.pickView.classList.add('pictured');
      paintedView = plain;
    } else if (!paintedView || paintedView !== plain) {
      showPicture(list, index, el.pickView, el.pickPicture);
      paintedView = '';
    }
  }

  // How far a tile is from what the grid shows, in pixels: 0 when on screen. The one in view comes
  // before all of them.
  function pictureRank(list, index) {
    if (index === inView(list)) {
      return -1;
    }
    var top = list.tiles[index].offsetTop - list.grid.scrollTop;
    return Math.max(0, top - list.grid.clientHeight, -top - list.tiles[index].offsetHeight);
  }

  function picturesWanted() {
    return shownList() !== null && state.screen === 'play' && state.link === 'open' && !document.hidden;
  }

  // Fetches the pictures that are missing, the most wanted ones first. Goes on by itself from one to
  // the next for as long as the player is choosing.
  function loadPictures() {
    clearTimeout(pictureTimer);
    var time = now();
    var list = shownList();
    var painted = list ? paintedAddress(list) : '';
    if (painted && !list.pictures[painted]) {
      list.pictures[painted] = newPicture(PaintedRetryMinMs);
    }
    while (picturesWanted() && pictureLoads < MaxPictureLoads) {
      var best = null;
      var bestRank = 0;
      var next = Infinity;
      // One past the end is the car in view in its paint, the most wanted of all.
      for (var i = 0; i <= list.items.length; i++) {
        var isPainted = i === list.items.length;
        var address = isPainted ? painted : list.items[i].picture;
        var picture = list.pictures[address];
        if (!picture || picture.url || picture.loading) {
          continue;
        }
        if (picture.after > time) {
          next = Math.min(next, picture.after);
          continue;
        }
        var rank = isPainted ? -2 : pictureRank(list, i);
        if (best === null || rank < bestRank) {
          best = address;
          bestRank = rank;
        }
      }
      if (best === null) {
        if (next < Infinity) {
          pictureTimer = setTimeout(loadPictures, next - time + 1);
        }
        return;
      }
      fetchPicture(list, best, list.pictures[best]);
    }
  }

  // As a blob rather than straight into the image elements: so a picture that is not made yet is told
  // from a broken link, and one answer serves both the grid and the big picture while the page lives.
  function fetchPicture(list, address, picture) {
    var over = false;
    var finish = function (blob) {
      if (over) {
        return;
      }
      over = true;
      picture.loading = false;
      if (!blob) {
        picture.after = now() + picture.waitMs;
        picture.waitMs = Math.min(PictureRetryMaxMs, picture.waitMs * PictureRetryGrowth);
      } else if (!picture.dropped) {
        picture.url = window.URL.createObjectURL(blob);
        for (var i = 0; i < list.items.length; i++) {
          if (list.items[i].picture === address) {
            showPicture(list, i, list.tiles[i], list.tiles[i].firstChild);
          }
        }
        if (list === shownList()) {
          showView(list);
        }
      }
      setTimeout(function () {
        pictureLoads--;
        loadPictures();
      }, blob ? 0 : PictureMissPauseMs);
    };
    pictureLoads++;
    picture.loading = true;
    try {
      var request = new window.XMLHttpRequest();
      request.open('GET', address);
      request.responseType = 'blob';
      request.timeout = PictureTimeoutMs;
      request.onload = function () {
        finish(request.status === 200 && request.response && request.response.size > 0 ? request.response : null);
      };
      request.onerror = request.ontimeout = request.onabort = function () {
        finish(null);
      };
      request.send();
    } catch (e) {
      finish(null);
    }
  }

  function levels(code) {
    return [Math.floor(code / 100), Math.floor(code / 10) % 10, code % 10];
  }

  function tune(code, paint) {
    var cars = state.cars;
    if (shownList() !== cars || !cars.editing || cars.ready || !canSend() || !cars.round || !cars.items[cars.index]) return;
    cars.tuning = Number(code);
    if (paint != null) cars.paint = Number(paint);
    choose(cars, cars.index, false);
    render();
  }

  // Match PlayerTuning.Adjust. A whole setup travels with the pick even when
  // several taps arrive between two frames of the game.
  function adjust(value) {
    var bars = levels(state.cars.tuning);
    var field = Math.abs(value) - 1, step = value > 0 ? 1 : -1;
    var next = (field + 1) % 3, last = (field + 2) % 3;
    var other = step * (bars[next] - bars[last]) >= 0 ? next : last;
    bars[field] += step;
    if (bars[field] < 1 || bars[field] > MaxRating) return;
    bars[other] -= step;
    tune(bars.join(''));
  }

  function renderPicker() {
    var list = shownList();
    var canTune = list === state.cars && !!list.tuning;
    flag('can-tune', canTune);
    flag('tuning', canTune && list.editing && !list.ready);
    flag('winner', hasWinner(list));
    if (!list) {
      return;
    }
    var index = inView(list);
    flag('ready', list.ready && !hasWinner(list));
    flag('few', list.items.length <= 6);
    put('pick.ready', list.ready, function (ready) {
      el.choose.setAttribute('aria-pressed', ready ? 'true' : 'false');
    });
    put('pick.view', [gridMoves, index, hasWinner(list)].join(':'), function () {
      var item = list.items[index] || cleanItem(null);
      el.pickName.textContent = item.name;
      el.trackLaps.textContent = item.laps || '';
      el.trackLaps.parentNode.classList[item.laps ? 'add' : 'remove']('known');
      for (var i = 0; i < list.tiles.length; i++) {
        list.tiles[i].classList[i === index ? 'add' : 'remove']('on');
      }
      keepInGrid(list.grid, list.tiles[index]);
    });
    put('pick.picture', [list.name, gridMoves, index, list.paint].join(':'), function () {
      showView(list);
    });
    put('pick.tuning', [list.name, gridMoves, index, list.tuning, list.paint, list.editing].join(':'), function () {
      var car = list.items[index] || cleanItem(null);
      var bars = canTune ? levels(list.tuning) : [car.speed, car.acceleration, car.handling];
      [el.carSpeed, el.carAcceleration, el.carHandling].forEach(function (bar, i) {
        bar.setAttribute('data-level', bars[i]);
        var level = byId('level' + i);
        level.textContent = bars[i];
        level.nextElementSibling.setAttribute('data-level', bars[i]);
      });
      var presets = document.querySelectorAll('[data-preset]');
      for (var i = 0; i < presets.length; i++) {
        presets[i].setAttribute('aria-pressed', Number(presets[i].getAttribute('data-preset')) === list.tuning ? 'true' : 'false');
      }
      var colors = byId('paintChoices');
      colors.hidden = list.paint == null;
      for (var j = 0; j < colors.children.length; j++) {
        colors.children[j].setAttribute('aria-pressed', j === list.paint ? 'true' : 'false');
      }
      byId('tune').setAttribute('aria-expanded', list.editing ? 'true' : 'false');
    });
    put('pick.votes', [gridMoves, index, list.votes.join(',')].join(':'), function () {
      showVotes(el.pickVotes, list.votes[index]);
      for (var i = 0; i < list.tiles.length; i++) {
        showVotes(list.tiles[i].lastChild, list.votes[i]);
      }
    });
    // Another one is in view, or loading may go on again.
    put('pick.pictures', [gridMoves, index, list.paint, picturesWanted()].join(':'), loadPictures);
  }

  // The badge holds a drawing and the number. Without votes there is none.
  function showVotes(badge, votes) {
    badge.lastChild.textContent = votes || '';
    badge.classList[votes ? 'add' : 'remove']('some');
  }

  // Scrolls the grid as little as it takes to have the whole tile on screen, and a little of the next
  // row, so that one sees where the grid goes on.
  function keepInGrid(grid, tile) {
    if (!tile) {
      return;
    }
    var above = tile.offsetTop - grid.scrollTop - GridMarginPx;
    var below = above + tile.offsetHeight + 2 * GridMarginPx - grid.clientHeight;
    if (above < 0) {
      grid.scrollTop += above;
    } else if (below > 0) {
      grid.scrollTop += below;
    }
  }

  /* ===== Buzz and sound ===== */

  var audio = null;
  var gameBuzzEnds = 0;     // until when the game's own buzz runs
  var cutTimer = 0;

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
    // A new buzz ends the one that runs, and a tick from a thumb must not cut off the hit of a missile.
    if (voice !== 'game' && now() < gameBuzzEnds) {
      return;
    }
    if (voice === 'game') {
      gameBuzzEnds = now() + [].concat(pattern).reduce(function (sum, ms) {
        return sum + ms;
      }, 0);
    }
    if (canVibrate) {
      try {
        // Returns false, or throws in old browsers, before the player has touched the page.
        clearTimeout(cutTimer);
        if (voice === 'game' && pattern.length === 1 && pattern[0] > 0 && pattern[0] < SureBuzzMs) {
          navigator.vibrate(SureBuzzMs);
          cutTimer = setTimeout(function () {
            navigator.vibrate(1);
          }, pattern[0]);
        } else {
          navigator.vibrate(pattern);
        }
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
          note(ThumpFromHz, at, Math.min(pattern[i], ThumpMaxMs), ThumpGain, ThumpToHz);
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

  // With a last pitch the note falls to it, and is rough enough for a small speaker to be heard.
  function note(hertz, afterMs, lengthMs, gain, lastHertz) {
    try {
      var start = audio.currentTime + afterMs / 1000;
      var end = start + lengthMs / 1000;
      var oscillator = audio.createOscillator();
      var volume = audio.createGain();
      oscillator.type = lastHertz ? 'sawtooth' : 'sine';
      oscillator.frequency.setValueAtTime(hertz, start);
      if (lastHertz) {
        oscillator.frequency.exponentialRampToValueAtTime(lastHertz, end);
      }
      volume.gain.setValueAtTime(0.0001, start);
      volume.gain.linearRampToValueAtTime(gain, start + 0.004);
      volume.gain.exponentialRampToValueAtTime(0.0001, end);
      oscillator.connect(volume);
      volume.connect(audio.destination);
      oscillator.start(start);
      oscillator.stop(end + 0.02);
    } catch (e) { /* no sound then */ }
  }

  // Called from a tap (JOIN first of all): browsers only let sound and buzz start from one. Calls ready
  // once the page can be felt or heard, which for sound may be a moment later.
  function unlockFeedback(ready) {
    var done = ready || noop;
    if (canVibrate || !state.feedback) {
      done();
      return;   // the page never needs to make a sound
    }
    try {
      var Context = window.AudioContext || window.webkitAudioContext;
      if (!audio && Context) {
        // An iPhone's silent switch would mute the page's sounds, which are there instead of a buzz. The
        // player has a switch of their own for them.
        if (navigator.audioSession) {
          navigator.audioSession.type = 'playback';
        }
        audio = new Context();
      }
      if (audio && audio.state !== 'running' && audio.resume) {
        var resumed = audio.resume();
        if (resumed && resumed.then) {
          resumed.then(done, noop);
        }
      } else {
        done();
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
    zoneBox.view = el.pickView.getBoundingClientRect();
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

  // The target is what the finger landed on, inside the element that has the role.
  function touchDown(role, pointer, x, y, target) {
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
    var list = shownList();
    if (hasWinner(list) && role !== 'gear') {
      return;   // the vote is over; only this phone's own menu still opens
    }
    var inDrive = role === 'steer' || role === 'pedal' || role === 'respawn';
    var inPicker = role === 'view' || role === 'tile' || role === 'choose';
    if ((inDrive && state.layout !== 'drive') || (role === 'menu' && state.layout !== 'menu') ||
        (inPicker && !list) || (role === 'back' && state.layout === 'drive')) {
      return;
    }
    measureZones();
    var time = now();
    var touch = { role: role, time: time, x0: x, y0: y, x: x, y: y };
    switch (role) {
      case 'steer':
        touch.centre = x;
        touch.anchor = y;
        touch.braking = false;
        steerTouches.push(touch);
        buzz(TickBuzzMs, 'tick');
        break;
      case 'pedal':
        touch.braking = false;
        touch.fired = false;
        touch.rest = null;   // where the thumb lies after firing, until it may fire again
        touch.trail = [{ time: time, x: x, y: y }];
        touch.firing = method() === 'buttons' && y < zoneBox.pedal.top + zoneBox.pedal.height * ButtonFireHeight;
        pedalTouches.push(touch);
        if (touch.firing) {
          fire(x < zoneBox.pedal.left + zoneBox.pedal.width * ButtonBrakeWidth);
        } else {
          buzz(TickBuzzMs, 'tick');
        }
        if (method() === 'buttons') {
          rollPedal(touch, x);
        } else if (rightBrakes() && state.item) {
          // A thumb that lies still sends nothing, so these see the handbrake come on.
          setTimeout(changed, BrakeWaitMs + 1);
          setTimeout(changed, FireWindowMs + 1);
        }
        break;
      case 'respawn':
        if (state.respawn) {
          pulse(Bit.North);
          state.fx.respawn++;
          buzz(TickBuzzMs, 'tick');
        }
        break;
      case 'menu':
      case 'view':
        touch.spent = false;
        break;
      case 'tile':
        touch.index = tileOf(list, target);
        touch.spent = touch.index < 0 || time - list.movedAt < GridRestMs;
        break;
      case 'back':
        if (list && list.ready) {
          // Only takes the choice back. The East button would reach the game after that, where it
          // would mean leaving the selection.
          if (choose(list, list.index, false)) {
            state.fx.back++;
          }
          break;
        }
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
        if (leftPulls()) {
          pullBrake(touch, y);
        }
        break;
      case 'pedal':
        pedalMove(touch, x, y, now());
        break;
      case 'menu':
        menuMove(touch, x, y);
        break;
      case 'view':
        viewMove(touch, x, y);
        break;
      case 'tile':
        if (Math.max(Math.abs(x - touch.x0), Math.abs(y - touch.y0)) > TileSlopMm * unit) {
          touch.spent = true;
        }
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
    var list = shownList();   // a touch in the picker never outlives its list: a new layout drops them all
    var still = Math.max(Math.abs(x - touch.x0), Math.abs(y - touch.y0)) < ButtonSlopMm * unit;
    switch (touch.role) {
      case 'steer':
        removeFrom(steerTouches, touch);
        break;
      case 'pedal':
        if (!cancelled) {
          pedalMove(touch, x, y, now());   // a quick slide often ends by lifting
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
      case 'view':
        if (!cancelled && !touch.spent) {
          tapView(x);
        }
        break;
      case 'tile':
        // A browser that scrolls says "cancelled"; an old one goes on telling where the finger is.
        if (!cancelled && !touch.spent && list.movedAt < touch.time && touch.index !== list.index) {
          bringIntoView(list, touch.index, touch.index > list.index ? 'right' : 'left');
        }
        break;
      case 'choose':
        if (!cancelled && still && choose(list, list.index, !list.ready)) {
          state.fx.choose++;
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
          openSettings();
        }
        break;
      default:
        break;
    }
    changed();
  }

  function fire(backwards) {
    pulse(backwards ? Bit.LeftShoulder : Bit.West);
    state.fireDir = backwards ? 'behind' : 'ahead';
    state.fx.fire++;
    buzz(FireBuzz, 'fire');
  }

  function steerMove(touch, x) {
    var lock = steerLockPx();
    if (x - touch.centre > lock) {
      touch.centre = x - lock;
    } else if (x - touch.centre < -lock) {
      touch.centre = x + lock;
    }
  }

  // The handbrake on the steering thumb. Screen y grows downwards.
  function pullBrake(touch, y) {
    var below = (y - touch.anchor) / unit;
    if (!touch.braking && below >= BrakeSlideMm) {
      touch.braking = true;
    }
    if (touch.braking) {
      if (below > BrakeSlideMm) {
        touch.anchor = y - BrakeSlideMm * unit;
      } else if (below <= BrakeSlideMm - BrakeReleaseMm) {
        touch.braking = false;
      }
    }
    // Also as it lets go, for a quick thumb is far up by then, and the next pull counts from there.
    if (!touch.braking && below < 0) {
      touch.anchor = y;
    }
  }

  function pedalMove(touch, x, y, time) {
    if (method() === 'buttons') {
      rollPedal(touch, x);   // there only the place of the thumb counts
      return;
    }
    var way = watchSlide(touch, x, y, time);
    if (way !== 0) {
      touch.fired = true;
      fire(way > 0);
    }
  }

  // Buttons: the thumb rolls between the handbrake and go. It lets go only a little past the line,
  // or a thumb resting on the line would pull the handbrake, and buzz, again and again.
  function rollPedal(touch, x) {
    var line = zoneBox.pedal.left + zoneBox.pedal.width * ButtonBrakeWidth;
    touch.braking = !touch.firing && (state.autoAccel || x < line + (touch.braking ? BrakeReleaseMm * unit : 0));
  }

  // Follows the right thumb's last moments: -1 when it has just slid up, 1 when down, else 0.
  function watchSlide(touch, x, y, time) {
    var trail = touch.trail;
    if (touch.rest) {
      if (time - touch.rest.time < FireRestMs) {
        if (Math.abs(y - touch.rest.y) > StillMm * unit) {
          touch.rest = { time: time, x: x, y: y };
        }
        return 0;
      }
      trail.push(touch.rest);
      touch.rest = null;
    }
    // A thumb at rest sends nothing, so it was at its last place until about a frame ago.
    var newest = last(trail);
    if (newest && time - newest.time > 34) {
      newest.time = time - 17;
    }
    while (trail.length && time - trail[0].time > FireWindowMs) {
      trail.shift();
    }
    for (var i = 0; i < trail.length; i++) {
      var travel = (y - trail[i].y) / unit;
      if (Math.abs(travel) >= FireSlideMm && Math.abs(travel) > Math.abs(x - trail[i].x) / unit) {
        trail.length = 0;
        touch.rest = { time: time, x: x, y: y };
        return travel < 0 ? -1 : 1;
      }
    }
    trail.push({ time: time, x: x, y: y });
    return 0;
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

  // The picture moves like any on a phone: pushed to the left it makes way for the next one.
  function viewMove(touch, x, y) {
    var dx = x - touch.x0;
    var dy = y - touch.y0;
    if (touch.spent || Math.max(Math.abs(dx), Math.abs(dy)) < SwipeMm * unit) {
      return;
    }
    touch.spent = true;
    if (Math.abs(dx) > Math.abs(dy)) {
      stepPick(dx < 0 ? 1 : -1);
    }
  }

  function tapView(x) {
    var along = (x - zoneBox.view.left) / zoneBox.view.width;
    if (along < ArrowWidth) {
      stepPick(-1);
    } else if (along > 1 - ArrowWidth) {
      stepPick(1);
    }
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
    attribute('data-method', method());

    flag('steering', !!s);
    flag('side-left', drive.side < 0);
    flag('side-right', drive.side > 0);
    flag('pedalling', !!p);
    flag('accel', drive.accel);
    flag('brake', drive.brake);
    put('buzz.handbrake', drive.brake, function (on) {
      if (on) {
        buzz(HandbrakeBuzz, 'handbrake');
      }
    });
    flag('item', state.item);
    flag('respawn', state.respawn);
    flag('auto', state.autoAccel);
    flag('right-brakes', rightBrakes());
    flag('left-pulls', leftPulls());
    flag('settings-open', state.settingsOpen);
    flag('can-fullscreen', canFullscreen() && !isFullscreen());
    flag('ios-browser', isIPhone && !navigator.standalone);
    renderSettings();
    renderPicker();

    if (s && zoneBox.steer && method() === 'thumbs') {
      place('steerMark', el.steerMark, s.centre - zoneBox.steer.left, s.y - zoneBox.steer.top);
      place('steerKnob', el.steerKnob, s.x - s.centre, 0);
    }
    if (p && zoneBox.pedal) {
      place('pedalMark', el.pedalMark, p.x - zoneBox.pedal.left, p.y - zoneBox.pedal.top);
    }
    if (method() === 'tilt') {
      put('tilt', Math.round(tiltSteer() * 100), function (percent) {
        el.tiltKnob.style.left = el.tiltDot.style.left = (50 + percent / 2) + '%';
      });
    }

    put('held.back', (heldButtons & (1 << Bit.East)) !== 0, function (held) {
      var change = held ? 'add' : 'remove';
      el.back.classList[change]('held');
      el.pickBack.classList[change]('held');
    });

    words('tag', el.tag, state.player > 0 ? 'P' + state.player + '  ' + state.name : state.name);
    words('link', el.linkText, state.link === 'lost' ? 'Connection lost. Reconnecting\u2026' : 'Connecting\u2026');

    put('toggle.autoAccel', state.autoAccel, function (on) {
      setToggles('autoAccel', on);
    });
    put('toggle.feedback', state.feedback, function (on) {
      setToggles('feedback', on);
    });

    replay('fire', el.fireFlash, function () {
      el.fireFlash.setAttribute('data-way', state.fireDir);
    });
    replay('respawn', el.respawn);
    replay('pause', el.pause);
    replay('back', shownList() ? el.pickBack : el.back);
    replay('choose', el.choose);
    replay('step', el.pickPicture, function () {
      el.pickPicture.setAttribute('data-from', state.stepDir);
    });
    replay('swipe', el.swipeAck, function () {
      el.swipeAck.setAttribute('data-dir', state.swipeDir);
    });
    replay('tap', el.tapAck, function () {
      var where = 'translate3d(' + Math.round(state.tapX) + 'px,' + Math.round(state.tapY) + 'px,0)';
      el.tapAck.style.webkitTransform = where;
      el.tapAck.style.transform = where;
    });
  }

  // The controller menu, and the parts of the join screen that say the same.
  function renderSettings() {
    var name = state.askSecure ? 'tilt' : state.method;
    put('pick.method', name, function (value) {
      setPicks('data-method-pick', value);
    });
    put('pick.sensitivity', state.sensitivity, function (value) {
      setPicks('data-sensitivity-pick', value);
      document.documentElement.style.setProperty('--lock', steerLockPx().toFixed(1) + 'px');
    });
    flag('ask-secure', state.askSecure);
    flag('tilt-before', state.tiltBefore && !state.secure);
    flag('link-plain', state.secure && state.link === 'connecting' && state.failures >= 2);

    var version = state.autoAccel ? 'auto' : 'manual';
    var how = Methods[name][version];
    if (state.askSecure) {
      how = 'Phones share their motion only with a secure page. Yours will warn that the connection is not private: ' +
        'that is this game, on your own network. Choose Advanced (or Show Details) and go on.';
    } else if (name === 'tilt' && state.motion === 'refused') {
      how = 'The phone did not allow motion, so your thumbs steer. To be asked again, close this tab and open the page anew.';
    } else if (name === 'tilt' && state.motion === 'none') {
      how = 'This phone gives no motion readings, so your thumbs steer.';
    }
    words('how', el.how, how);
    words('howJoin', el.howJoin, 'Hold the phone sideways. ' + Methods[state.method][version]);
    words('howBuzz', el.howBuzz, !state.feedback ? '' : canVibrate ?
      'No buzz when you switch this on? Look at the phone\'s silent mode and battery saver. ' +
        'If only the short ones are missing, turn on touch vibration in its settings.' :
      'This browser cannot vibrate the phone, so it plays sounds. Turn the volume up.');
    words('controls', el.controlsName, Methods[state.method].name);
  }

  function setPicks(name, value) {
    var buttons = document.querySelectorAll('[' + name + ']');
    for (var i = 0; i < buttons.length; i++) {
      buttons[i].setAttribute('aria-pressed', buttons[i].getAttribute(name) === value ? 'true' : 'false');
    }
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
    if (state.method === 'tilt') {
      startMotion();
    }
    state.failures = 0;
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

  function openSettings() {
    dropTouches();
    state.settingsOpen = true;
    changed();
  }

  function closeSettings() {
    state.settingsOpen = false;
    state.askSecure = false;
    changed();
  }

  function chooseMethod(name) {
    unlockFeedback();
    state.askSecure = name === 'tilt' && !state.secure;
    if (!state.askSecure) {
      dropTouches();
      state.method = name;
      save('method', name);
      if (name === 'tilt') {
        startMotion();
      } else {
        stopMotion();
      }
    }
    changed();
  }

  function chooseSensitivity(name) {
    state.sensitivity = name;
    save('sensitivity', name);
    changed();
  }

  function centreTilt() {
    tilt.centre = clamp(tilt.degrees, -TiltMaxCentreDeg, TiltMaxCentreDeg);
    save('tiltCentre', tilt.centre.toFixed(1));
    changed();
  }

  // The secure page is another site to the browser, with a memory of its own. So what this one
  // knows goes along in the address, after the #, which stays in the phone. The id among it is
  // what gives the player the same kart back.
  function pageUrl(scheme, methodName) {
    var carried = {
      id: id,
      name: cleanName(state.screen === 'connect' ? el.name.value : state.name),
      method: methodName,
      sensitivity: state.sensitivity,
      autoAccel: state.autoAccel ? '1' : '0',
      feedback: state.feedback ? '1' : '0'
    };
    var parts = [];
    for (var key in carried) {
      if (Object.prototype.hasOwnProperty.call(carried, key)) {
        parts.push(key + '=' + encodeURIComponent(carried[key]));
      }
    }
    return scheme + '://' + location.host + '/#' + parts.join('&');
  }

  function openSecurePage() {
    save('tiltBefore', '1');
    location.href = pageUrl('https', 'tilt');
  }

  // For a phone that shows the secure page but will not open a WebSocket on it.
  function openPlainPage() {
    location.href = pageUrl('http', DefaultMethod);
  }

  // Takes over what the other page sent along, and cleans the address.
  function readCarried() {
    var checks = {
      id: /^[0-9a-f]{32}$/,
      name: /^.{1,64}$/,
      method: /^(thumbs|tilt|buttons)$/,
      sensitivity: /^(low|normal|high)$/,
      autoAccel: /^[01]$/,
      feedback: /^[01]$/
    };
    var parts = location.hash.substring(1).split('&');
    var known = false;
    for (var i = 0; i < parts.length; i++) {
      var at = parts[i].indexOf('=');
      var key = parts[i].substring(0, Math.max(at, 0));
      var value = '';
      try {
        value = decodeURIComponent(parts[i].substring(at + 1));
      } catch (e) { /* not from this page */ }
      if (Object.prototype.hasOwnProperty.call(checks, key) && checks[key].test(value)) {
        save(key, value);
        known = true;
      }
    }
    if (!known) {
      return;
    }
    if (!state.secure) {
      save('tiltBefore', '0');   // sent back here: the secure page did not work
    }
    state.sensitivity = choice(Sensitivities, load('sensitivity', 'normal'), 'normal');
    state.autoAccel = load('autoAccel', '1') === '1';
    state.feedback = load('feedback', '1') !== '0';
    try {
      history.replaceState(null, '', location.pathname + location.search);
    } catch (e) { /* the address keeps its tail */ }
  }

  function toggleSetting(setting) {
    state[setting] = !state[setting];
    save(setting, state[setting] ? '1' : '0');
    unlockFeedback(setting === 'feedback' && state.feedback ? function () {
      buzz(TryBuzz, 'game');
    } : null);
    changed();
  }

  function refreshSurroundings() {
    var portrait = window.matchMedia ? window.matchMedia('(orientation: portrait)').matches
      : window.innerHeight > window.innerWidth;
    if (portrait && !state.portrait) {
      dropTouches();
    }
    state.portrait = portrait;
    gridMoves++;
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
  // pointer, captured by the element it landed on, so it keeps its role wherever it slides. With
  // "scrolls" the browser may scroll the element, and then takes the finger over (a cancel).
  function bind(element, role, scrolls) {
    if (window.PointerEvent) {
      element.addEventListener('pointerdown', function (event) {
        if (event.pointerType === 'mouse' && event.button !== 0) {
          return;
        }
        if (!scrolls) {
          event.preventDefault();
          try {
            element.setPointerCapture(event.pointerId);
          } catch (e) { /* touch pointers are captured anyway */ }
        }
        touchDown(role, event.pointerId, event.clientX, event.clientY, event.target);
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
      if (!scrolls) {
        event.preventDefault();
      }
      for (var i = 0; i < event.changedTouches.length; i++) {
        var finger = event.changedTouches[i];
        handle('t' + finger.identifier, finger.clientX, finger.clientY, finger.target);
      }
    };
    var active = { passive: false };
    element.addEventListener('touchstart', function (event) {
      each(event, function (pointer, x, y, target) {
        touchDown(role, pointer, x, y, target);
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

  function bindGrid(list, grid) {
    list.grid = grid;
    bind(grid, 'tile', true);
    grid.addEventListener('scroll', function () {
      list.movedAt = now();
    });
  }

  function onClick(elementId, action) {
    byId(elementId).addEventListener('click', function (event) {
      event.preventDefault();
      action();
    });
  }

  function onPick(name, action) {
    var buttons = document.querySelectorAll('[' + name + ']');
    var listen = function (button) {
      button.addEventListener('click', function (event) {
        event.preventDefault();
        action(button.getAttribute(name));
      });
    };
    for (var i = 0; i < buttons.length; i++) {
      listen(buttons[i]);
    }
  }

  function start() {
    var names = ['awake', 'name', 'pad', 'steer', 'pedal', 'respawn', 'menuPad', 'back', 'pause', 'gear', 'tag',
      'steerMark', 'steerKnob', 'pedalMark', 'fireFlash', 'swipeAck', 'tapAck', 'linkText',
      'how', 'howJoin', 'howBuzz', 'controlsName', 'tiltKnob', 'tiltDot', 'pickView', 'pickPicture', 'pickName', 'pickVotes', 'carSpeed',
      'carAcceleration', 'carHandling', 'trackLaps', 'pickBack', 'choose', 'carGrid', 'trackGrid'];
    for (var i = 0; i < names.length; i++) {
      el[names[i]] = byId(names[i]);
    }
    for (var effect in state.fx) {
      if (Object.prototype.hasOwnProperty.call(state.fx, effect)) {
        seenFx[effect] = state.fx[effect];
      }
    }

    readCarried();
    state.method = choice(Methods, load('method', DefaultMethod), DefaultMethod);
    if (state.method === 'tilt' && !state.secure) {
      state.method = DefaultMethod;
    }
    state.tiltBefore = load('tiltBefore', '0') === '1';
    tilt.centre = clamp(Number(load('tiltCentre', '0')) || 0, -TiltMaxCentreDeg, TiltMaxCentreDeg);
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
    document.documentElement.style.setProperty('--fire-height', ButtonFireHeight * 100 + '%');
    document.documentElement.style.setProperty('--brake-width', ButtonBrakeWidth * 100 + '%');

    bind(el.steer, 'steer');
    bind(el.pedal, 'pedal');
    bind(el.respawn, 'respawn');
    bind(el.menuPad, 'menu');
    bind(el.back, 'back');
    bind(el.pause, 'pause');
    bind(el.gear, 'gear');
    bind(el.pickView, 'view');
    bind(el.pickBack, 'back');
    bind(el.choose, 'choose');
    bindGrid(state.cars, el.carGrid);
    bindGrid(state.tracks, el.trackGrid);

    byId('joinForm').addEventListener('submit', function (event) {
      event.preventDefault();
      join();
    });
    onClick('settingsDone', closeSettings);
    onClick('tune', function () {
      dropTouches();
      state.cars.editing = !state.cars.editing;
      render();
    });
    onClick('tuneDone', function () { state.cars.editing = false; render(); });
    onPick('data-preset', tune);
    onPick('data-adjust', adjust);
    onPick('data-paint', function (paint) { tune(state.cars.tuning, paint); });
    onClick('controls', openSettings);
    onClick('openSecure', openSecurePage);
    onClick('joinTilt', openSecurePage);
    onClick('linkPlain', openPlainPage);
    onClick('centre', centreTilt);
    onPick('data-method-pick', chooseMethod);
    onPick('data-sensitivity-pick', chooseSensitivity);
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
    el.pad.addEventListener('touchstart', function (event) {
      if (!nativePickerTouch(event.target)) {
        event.preventDefault();
      }
    }, active);
    document.addEventListener('touchmove', function (event) {
      if (nativePickerTouch(event.target)) {
        return;   // allow native scrolling
      }
      // The controller menu may be higher than a small phone, and then it scrolls.
      var inMenu = state.settingsOpen && byId('settings').contains(event.target);
      if ((state.screen === 'play' && !inMenu) || event.touches.length > 1) {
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
    tiltDegrees: tiltDegrees,
    pageUrl: pageUrl,
    state: state,
    tuning: function () {
      return {
        pxPerMm: unit,
        steerLockMm: SteerLockMm,
        steerDeadZone: SteerDeadZone,
        tiltLockDeg: TiltLockDeg,
        buttonSteerMs: ButtonSteerMs,
        sensitivities: Sensitivities,
        brakeSlideMm: BrakeSlideMm,
        brakeReleaseMm: BrakeReleaseMm,
        fireSlideMm: FireSlideMm,
        fireWindowMs: FireWindowMs,
        fireRestMs: FireRestMs,
        brakeWaitMs: BrakeWaitMs,
        swipeMm: SwipeMm,
        pulseFrames: PulseFrames,
        retryMinMs: RetryMinMs,
        retryMaxMs: RetryMaxMs,
        linkSilenceMs: LinkSilenceMs,
        maxPictureLoads: MaxPictureLoads,
        tileSlopMm: TileSlopMm
      };
    }
  };

  start();
})();
