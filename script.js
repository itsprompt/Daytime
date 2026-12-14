(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const $$ = (selector) => [...document.querySelectorAll(selector)];

  const SETTINGS_KEY = "daytime.settings.v2";
  const HISTORY_KEY = "daytime.history.v1";

  const defaults = {
    name: "",
    duration: 300,
    focusMinutes: 25,
    breakMinutes: 5,
    autoStart: false,
    autoRepeat: false,
    autoFocus: false,
    ringtone: "chime",
    volume: 60,
  };

  const soundNames = {
    chime: "Soft chime",
    digital: "Digital alarm",
    bell: "Gentle bell",
    pulse: "Pulse",
    silent: "Silent",
  };

  function readStorage(key, fallback) {
    try {
      return JSON.parse(localStorage.getItem(key)) ?? fallback;
    } catch {
      return fallback;
    }
  }

  function writeStorage(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (error) {
      console.warn("[Daytime::Storage]", error);
    }
  }

  function clamp(value, min, max) {
    const number = Number(value);

    return Number.isFinite(number)
      ? Math.min(max, Math.max(min, Math.floor(number)))
      : min;
  }

  let settings = {
    ...defaults,
    ...readStorage(SETTINGS_KEY, {}),
  };

  settings.name = String(settings.name || "");
  settings.duration = clamp(settings.duration, 1, 359999);
  settings.focusMinutes = clamp(settings.focusMinutes, 1, 180);
  settings.breakMinutes = clamp(settings.breakMinutes, 1, 60);
  settings.volume = clamp(settings.volume, 0, 100);

  if (!Object.hasOwn(soundNames, settings.ringtone)) {
    settings.ringtone = "chime";
  }

  let history = readStorage(HISTORY_KEY, []);

  if (!Array.isArray(history)) {
    history = [];
  }

  let mode = "timer";
  let phase = "focus";

  let running = false;
  let started = false;
  let completed = false;

  let remaining = settings.duration * 1000;
  let elapsed = 0;
  let sessionDuration = remaining;

  let deadline = 0;
  let startedAt = 0;

  let laps = [];
  let draftSound = settings.ringtone;

  let audioContext = null;
  let alarmInterval = null;
  const activeSounds = new Set();

  let toastTimeout = null;
  let confirmResolver = null;

  let notificationRequested = false;
  let notificationPending = null;
  let activeNotification = null;

  const setupDialog = $("setup-dialog");
  const confirmDialog = $("confirm-dialog");

  /* Utilities */

  function formatTime(milliseconds, countdown = false) {
    const total = Math.max(
      0,
      countdown
        ? Math.ceil(milliseconds / 1000)
        : Math.floor(milliseconds / 1000),
    );

    return [
      Math.floor(total / 3600),
      Math.floor((total % 3600) / 60),
      total % 60,
    ]
      .map((value) => String(value).padStart(2, "0"))
      .join(":");
  }

  function getDuration() {
    if (mode === "focus") {
      return (
        (phase === "focus" ? settings.focusMinutes : settings.breakMinutes) *
        60000
      );
    }

    if (mode === "stopwatch") {
      return 0;
    }

    return settings.duration * 1000;
  }

  function currentElapsed() {
    return elapsed + (running ? Date.now() - startedAt : 0);
  }

  function defaultSessionName() {
    if (mode === "focus") {
      return phase === "focus" ? "Focus session" : "Break";
    }

    return mode === "stopwatch" ? "Stopwatch session" : "Untitled session";
  }

  function showToast(message) {
    clearTimeout(toastTimeout);

    $("toast").textContent = message;
    $("toast").classList.add("visible");

    toastTimeout = setTimeout(() => {
      $("toast").classList.remove("visible");
    }, 2600);
  }

  /* Notifications */

  function notificationsSupported() {
    return "Notification" in window && window.isSecureContext;
  }

  function updateNotificationSettings() {
    const button = $("enable-notifications");
    const description = $("notification-description");

    if (!button || !description) return;

    if (!notificationsSupported()) {
      button.textContent = "Unavailable";
      button.disabled = true;

      description.textContent =
        "Notifications are unavailable in this browser.";

      return;
    }

    switch (Notification.permission) {
      case "granted":
        button.textContent = "Enabled";
        button.disabled = true;

        description.textContent = "Desktop notifications are enabled.";

        break;

      case "denied":
        button.textContent = "Blocked";
        button.disabled = true;

        description.textContent =
          "Allow notifications in your browser site settings.";

        break;

      default:
        button.textContent = "Enable";
        button.disabled = false;

        description.textContent = "Get notified when your session finishes.";
    }
  }

  async function requestNotificationPermission(manual = false) {
    if (!notificationsSupported()) {
      return false;
    }

    if (Notification.permission === "granted") {
      return true;
    }

    if (Notification.permission === "denied") {
      updateNotificationSettings();
      return false;
    }

    if (notificationPending) {
      return notificationPending;
    }

    if (notificationRequested && !manual) {
      return false;
    }

    notificationRequested = true;

    notificationPending = (async () => {
      try {
        const permission = await Notification.requestPermission();

        if (permission === "granted") {
          showToast("Desktop notifications enabled.");
          return true;
        }

        if (permission === "denied") {
          showToast("Notification permission blocked.");
        }

        return false;
      } catch (error) {
        console.warn("[Daytime::Notifications]", error);

        return false;
      } finally {
        updateNotificationSettings();
      }
    })();

    try {
      return await notificationPending;
    } finally {
      notificationPending = null;
    }
  }

  function closeNotification() {
    if (activeNotification) {
      activeNotification.close();
      activeNotification = null;
    }
  }

  function sendNotification(title, message) {
    if (!notificationsSupported() || Notification.permission !== "granted") {
      return;
    }

    try {
      closeNotification();

      const notification = new Notification(title, {
        body: message,
        tag: "daytime-session",
        silent: true,
      });

      activeNotification = notification;

      notification.onclick = () => {
        window.focus();
        notification.close();
      };

      notification.onclose = () => {
        if (activeNotification === notification) {
          activeNotification = null;
        }
      };

      notification.onerror = (error) => {
        console.warn("[Daytime::Notifications]", error);
      };
    } catch (error) {
      console.warn("[Daytime::Notifications]", error);
    }
  }

  function notifyCompletion(type) {
    const titles = {
      timer: "Time's up",
      focus: "Focus session complete",
      break: "Break complete",
    };

    const messages = {
      timer: "Your timer has finished.",
      focus: "Your focus session has finished.",
      break: "Your break has finished.",
    };

    const name = settings.name.trim();

    sendNotification(
      titles[type] || "Session complete",
      name
        ? `${name} — ${messages[type] || "Session complete."}`
        : messages[type] || "Your session has finished.",
    );
  }

  $("enable-notifications")?.addEventListener("click", () =>
    requestNotificationPermission(true),
  );

  window.addEventListener("focus", updateNotificationSettings);

  /* Confirmation dialog */

  function askConfirmation(title, message) {
    if (confirmResolver) {
      return Promise.resolve(false);
    }

    $("confirm-title").textContent = title;
    $("confirm-message").textContent = message;

    confirmDialog.showModal();

    return new Promise((resolve) => {
      confirmResolver = resolve;
    });
  }

  function resolveConfirmation(value) {
    const resolver = confirmResolver;

    confirmResolver = null;
    confirmDialog.close();

    if (resolver) {
      resolver(value);
    }
  }

  $("confirm-cancel").addEventListener("click", () =>
    resolveConfirmation(false),
  );

  $("confirm-accept").addEventListener("click", () =>
    resolveConfirmation(true),
  );

  confirmDialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    resolveConfirmation(false);
  });

  /* Audio engine */

  async function initializeAudio() {
    try {
      const AudioEngine = window.AudioContext || window.webkitAudioContext;

      if (!AudioEngine) {
        return false;
      }

      if (!audioContext) {
        audioContext = new AudioEngine();
      }

      if (audioContext.state === "suspended") {
        await audioContext.resume();
      }

      return audioContext.state === "running";
    } catch (error) {
      console.warn("[Daytime::Audio]", error);
      return false;
    }
  }

  function tone(
    frequency,
    duration,
    offset = 0,
    type = "sine",
    volume = settings.volume,
  ) {
    if (!audioContext || volume <= 0) {
      return;
    }

    const oscillator = audioContext.createOscillator();

    const gain = audioContext.createGain();

    const time = audioContext.currentTime + offset;

    const amplitude = Math.max(0.0002, (volume / 100) * 0.22);

    oscillator.type = type;

    oscillator.frequency.setValueAtTime(frequency, time);

    gain.gain.setValueAtTime(0.0001, time);

    gain.gain.exponentialRampToValueAtTime(amplitude, time + 0.015);

    gain.gain.exponentialRampToValueAtTime(0.0001, time + duration);

    oscillator.connect(gain);
    gain.connect(audioContext.destination);

    activeSounds.add(oscillator);

    oscillator.onended = () => {
      activeSounds.delete(oscillator);
      oscillator.disconnect();
      gain.disconnect();
    };

    oscillator.start(time);
    oscillator.stop(time + duration + 0.01);
  }

  function playRingtone(sound = settings.ringtone, volume = settings.volume) {
    const play = (frequency, duration, offset = 0, type = "sine") => {
      tone(frequency, duration, offset, type, volume);
    };

    switch (sound) {
      case "chime":
        play(523.25, 0.5);
        play(659.25, 0.5, 0.24);
        play(783.99, 0.8, 0.48);
        break;

      case "digital":
        for (let i = 0; i < 4; i++) {
          play(1050, 0.14, i * 0.22, "triangle");
        }
        break;

      case "bell":
        play(880, 1.3);
        play(1760, 0.6);
        play(660, 1.2, 0.65);
        break;

      case "pulse":
        play(440, 0.2, 0, "triangle");
        play(440, 0.2, 0.3, "triangle");
        play(660, 0.4, 0.6, "triangle");
        break;

      case "silent":
        break;
    }
  }

  function stopSounds() {
    for (const oscillator of activeSounds) {
      try {
        oscillator.stop();
      } catch {
        // Oscillator has already stopped.
      }
    }

    activeSounds.clear();
  }

  function stopAlarm() {
    clearInterval(alarmInterval);
    alarmInterval = null;

    stopSounds();

    $("alarm-banner").hidden = true;
  }

  function startAlarm(repeating = true) {
    stopAlarm();

    $("alarm-banner").hidden = false;

    if (settings.ringtone === "silent" || settings.volume === 0) {
      return;
    }

    playRingtone();

    if (repeating) {
      alarmInterval = setInterval(() => playRingtone(), 2500);
    }
  }

  $("silence").addEventListener("click", () => {
    stopAlarm();
    closeNotification();
  });

  /* Rendering */

  function render() {
    const value = mode === "stopwatch" ? currentElapsed() : remaining;

    $("display").textContent = formatTime(value, mode !== "stopwatch");

    $("session-name").textContent =
      settings.name.trim() || defaultSessionName();

    const progress =
      sessionDuration > 0
        ? Math.min(100, Math.max(0, (1 - remaining / sessionDuration) * 100))
        : 0;

    $("progress").style.width = `${progress}%`;

    $("progress-container").hidden = mode === "stopwatch";

    document.title = running
      ? `${$("display").textContent} — Daytime`
      : completed
        ? "Session complete — Daytime"
        : "Daytime";
  }

  function updateControls() {
    if (running) {
      $("start").textContent = "Pause";
    } else if (started) {
      $("start").textContent = "Resume";
    } else if (mode === "stopwatch") {
      $("start").textContent = "Start stopwatch";
    } else if (mode === "focus") {
      $("start").textContent =
        phase === "focus" ? "Start focus" : "Start break";
    } else {
      $("start").textContent = "Start timer";
    }

    $("presets").hidden = mode !== "timer";

    $("lap").hidden = mode !== "stopwatch";
    $("lap").disabled = !running;

    $("finish").hidden = mode !== "stopwatch";
    $("finish").disabled = !started;

    $$("[data-duration]").forEach((button) => {
      button.disabled = started;

      button.classList.toggle(
        "selected",
        Number(button.dataset.duration) === settings.duration,
      );
    });

    $("sound-label").textContent = soundNames[settings.ringtone];

    const behavior = [];

    if (settings.autoStart) {
      behavior.push("Auto-start");
    }

    if (mode === "timer" && settings.autoRepeat) {
      behavior.push("Auto-repeat");
    }

    if (mode === "focus" && settings.autoFocus) {
      behavior.push("Auto-transition");
    }

    $("behavior-label").textContent = behavior.join(" · ") || "Manual start";
  }

  /* Timer engine */

  function reset() {
    running = false;
    started = false;
    completed = false;

    elapsed = 0;
    deadline = 0;
    startedAt = 0;

    remaining = getDuration();
    sessionDuration = remaining;

    laps = [];

    stopAlarm();
    closeNotification();

    renderLaps();
    updateControls();
    render();
  }

  function startSession({ preserveAlarm = false } = {}) {
    if (!preserveAlarm) {
      stopAlarm();
      closeNotification();
    }

    if (!started) {
      remaining = getDuration();
      sessionDuration = remaining;
      elapsed = 0;
      laps = [];

      renderLaps();
    }

    if (mode !== "stopwatch" && remaining <= 0) {
      showToast("Please configure a valid duration.");

      return;
    }

    running = true;
    started = true;
    completed = false;

    startedAt = Date.now();
    deadline = startedAt + remaining;

    updateControls();
    render();
  }

  function pauseSession() {
    if (!running) return;

    if (mode === "stopwatch") {
      elapsed = currentElapsed();
    } else {
      remaining = Math.max(0, deadline - Date.now());

      if (remaining === 0) {
        completeCountdown();
        return;
      }
    }

    running = false;

    updateControls();
    render();
  }

  function completeCountdown() {
    if (!running) return;

    running = false;
    started = false;
    completed = true;
    remaining = 0;

    const completedType = mode === "focus" ? phase : "timer";

    saveSession(sessionDuration, completedType);

    notifyCompletion(completedType);

    let shouldRestart = false;

    if (mode === "focus") {
      phase = phase === "focus" ? "break" : "focus";

      shouldRestart = settings.autoFocus;
    } else {
      shouldRestart = settings.autoRepeat;
    }

    updateControls();
    render();

    startAlarm(!shouldRestart);

    if (shouldRestart) {
      startSession({
        preserveAlarm: true,
      });

      $("alarm-banner").hidden = true;

      showToast(
        mode === "focus"
          ? phase === "focus"
            ? "Focus session started."
            : "Break started."
          : "Timer restarted.",
      );
    } else if (mode === "focus") {
      showToast(
        phase === "break" ? "Focus session complete." : "Break complete.",
      );
    }
  }

  function tick() {
    if (!running) return;

    if (mode !== "stopwatch") {
      remaining = Math.max(0, deadline - Date.now());

      if (remaining === 0) {
        completeCountdown();
        return;
      }
    }

    render();
  }

  $("start").addEventListener("click", () => {
    if (running) {
      pauseSession();
      return;
    }

    // Both APIs are called directly from
    // the user's click to satisfy browser
    // user-interaction requirements.

    void initializeAudio();

    if (mode !== "stopwatch") {
      void requestNotificationPermission();
    }

    startSession();
  });

  $("reset").addEventListener("click", reset);

  /* Timer modes */

  async function switchMode(nextMode) {
    if (nextMode === mode) return;

    if (started) {
      const accepted = await askConfirmation(
        "Switch timer mode?",
        "Your current session will be reset.",
      );

      if (!accepted) return;
    }

    mode = nextMode;
    phase = "focus";

    $$(".tab").forEach((tab) => {
      const active = tab.dataset.mode === mode;

      tab.classList.toggle("active", active);

      tab.setAttribute("aria-pressed", String(active));
    });

    reset();
  }

  $$(".tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      switchMode(tab.dataset.mode);
    });
  });

  $$("[data-duration]").forEach((button) => {
    button.addEventListener("click", () => {
      if (started) return;

      settings.duration = Number(button.dataset.duration);

      writeStorage(SETTINGS_KEY, settings);

      reset();
    });
  });

  /* Setup dialog */

  function openSetup() {
    $("name-input").value = settings.name;

    $("hours").value = Math.floor(settings.duration / 3600);

    $("minutes").value = Math.floor((settings.duration % 3600) / 60);

    $("seconds").value = settings.duration % 60;

    $("focus-minutes").value = settings.focusMinutes;

    $("break-minutes").value = settings.breakMinutes;

    $("auto-start").checked = settings.autoStart;

    $("auto-repeat").checked = settings.autoRepeat;

    $("auto-focus").checked = settings.autoFocus;

    $("timer-settings").hidden = mode !== "timer";

    $("focus-settings").hidden = mode !== "focus";

    $("volume").value = settings.volume;

    draftSound = settings.ringtone;

    updateSoundSelect();
    updateVolume();
    updateApplyButton();
    updateNotificationSettings();

    $("setup-error").hidden = true;

    closeSoundSelect();

    setupDialog.showModal();
  }

  function closeSetup() {
    closeSoundSelect();

    if (alarmInterval === null) {
      stopSounds();
    }

    setupDialog.close();
  }

  $("setup-button").addEventListener("click", openSetup);

  $("close-setup").addEventListener("click", closeSetup);

  $("cancel-setup").addEventListener("click", closeSetup);

  setupDialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeSetup();
  });

  function updateApplyButton() {
    $("apply-setup").textContent = $("auto-start").checked
      ? "Apply and start"
      : "Apply settings";
  }

  $("auto-start").addEventListener("change", updateApplyButton);

  $$("[data-step]").forEach((button) => {
    button.addEventListener("click", () => {
      const input = $(button.dataset.step);

      const change = Number(button.dataset.change);

      input.value = clamp(
        Number(input.value) + change,
        Number(input.min),
        Number(input.max),
      );
    });
  });

  $("setup-form").addEventListener("submit", async (event) => {
    event.preventDefault();

    const duration =
      clamp($("hours").value, 0, 99) * 3600 +
      clamp($("minutes").value, 0, 59) * 60 +
      clamp($("seconds").value, 0, 59);

    if (mode === "timer" && duration <= 0) {
      $("setup-error").textContent =
        "Timer duration must be at least one second.";

      $("setup-error").hidden = false;

      return;
    }

    const nextSettings = {
      name: $("name-input").value.trim(),

      duration: mode === "timer" ? duration : settings.duration,

      focusMinutes: clamp($("focus-minutes").value, 1, 180),

      breakMinutes: clamp($("break-minutes").value, 1, 60),

      autoStart: $("auto-start").checked,

      autoRepeat: $("auto-repeat").checked,

      autoFocus: $("auto-focus").checked,

      ringtone: draftSound,

      volume: clamp($("volume").value, 0, 100),
    };

    $("apply-setup").disabled = true;

    try {
      if (nextSettings.autoStart) {
        void initializeAudio();

        if (mode !== "stopwatch") {
          void requestNotificationPermission();
        }
      }

      if (started) {
        const accepted = await askConfirmation(
          "Apply new settings?",
          "Applying these settings will reset your current session.",
        );

        if (!accepted) return;
      }

      settings = nextSettings;

      writeStorage(SETTINGS_KEY, settings);

      closeSetup();
      reset();

      if (settings.autoStart) {
        startSession();

        showToast("Settings applied. Session started.");
      } else {
        showToast("Settings applied.");
      }
    } finally {
      $("apply-setup").disabled = false;
    }
  });

  /* Custom ringtone dropdown */

  function updateSoundSelect() {
    $("ringtone-text").textContent = soundNames[draftSound];

    $$("[data-sound]").forEach((button) => {
      button.classList.toggle("selected", button.dataset.sound === draftSound);
    });
  }

  function closeSoundSelect() {
    $("ringtone-options").hidden = true;

    $("ringtone-trigger").setAttribute("aria-expanded", "false");
  }

  $("ringtone-trigger").addEventListener("click", () => {
    const open = $("ringtone-options").hidden;

    $("ringtone-options").hidden = !open;

    $("ringtone-trigger").setAttribute("aria-expanded", String(open));
  });

  $$("[data-sound]").forEach((button) => {
    button.addEventListener("click", () => {
      draftSound = button.dataset.sound;

      updateSoundSelect();
      closeSoundSelect();

      $("ringtone-trigger").focus();
    });
  });

  document.addEventListener("click", (event) => {
    if (!$("ringtone-select").contains(event.target)) {
      closeSoundSelect();
    }
  });

  $("ringtone-select").addEventListener("keydown", (event) => {
    const options = $$("[data-sound]");

    const index = options.indexOf(document.activeElement);

    if (event.key === "Escape") {
      if (!$("ringtone-options").hidden) {
        event.preventDefault();
        event.stopPropagation();

        closeSoundSelect();
        $("ringtone-trigger").focus();
      }
    }

    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();

      $("ringtone-options").hidden = false;

      $("ringtone-trigger").setAttribute("aria-expanded", "true");

      const direction = event.key === "ArrowDown" ? 1 : -1;

      const next =
        index < 0 ? 0 : (index + direction + options.length) % options.length;

      options[next]?.focus();
    }
  });

  /* Volume and preview */

  function updateVolume() {
    const value = $("volume").value;

    $("volume-value").textContent = `${value}%`;

    $("volume").style.setProperty("--range-fill", `${value}%`);
  }

  $("volume").addEventListener("input", updateVolume);

  $("preview-sound").addEventListener("click", async () => {
    if (draftSound === "silent") {
      showToast("Silent mode selected.");
      return;
    }

    const audioAvailable = await initializeAudio();

    if (!audioAvailable) {
      showToast("Audio is unavailable.");
      return;
    }

    stopAlarm();

    playRingtone(draftSound, Number($("volume").value));
  });

  /* Stopwatch */

  $("lap").addEventListener("click", () => {
    if (mode !== "stopwatch" || !running) {
      return;
    }

    laps.push(currentElapsed());
    renderLaps();
  });

  $("finish").addEventListener("click", () => {
    if (mode !== "stopwatch" || !started) {
      return;
    }

    const duration = currentElapsed();

    running = false;
    started = false;
    completed = true;
    elapsed = duration;

    saveSession(duration, "stopwatch");

    updateControls();
    render();

    showToast("Stopwatch session saved.");
  });

  function renderLaps() {
    const container = $("laps");

    container.replaceChildren();
    container.hidden = laps.length === 0;

    laps.forEach((lap, index) => {
      const row = document.createElement("div");

      row.className = "lap-item";

      const label = document.createElement("span");

      label.textContent = `Lap ${index + 1}`;

      const time = document.createElement("span");

      time.className = "lap-time";
      time.textContent = formatTime(lap);

      row.append(label, time);
      container.append(row);
    });
  }

  /* History */

  function saveSession(duration, type) {
    const names = {
      timer: "Timer session",
      stopwatch: "Stopwatch session",
      focus: "Focus session",
      break: "Break",
    };

    history.unshift({
      name: settings.name.trim() || names[type],

      type,
      duration,

      completedAt: new Date().toISOString(),
    });

    history = history.slice(0, 200);

    writeStorage(HISTORY_KEY, history);

    renderHistory();
  }

  function renderHistory() {
    const container = $("history");

    container.replaceChildren();

    $("clear-history").disabled = history.length === 0;

    if (history.length === 0) {
      const empty = document.createElement("div");

      empty.className = "empty-state";

      const title = document.createElement("strong");

      title.textContent = "Nothing here yet.";

      const description = document.createElement("span");

      description.textContent = "Your completed sessions will appear here.";

      empty.append(title, description);

      container.append(empty);

      return;
    }

    history.forEach((session) => {
      if (!session || typeof session !== "object") {
        return;
      }

      const row = document.createElement("div");

      row.className = "history-item";

      const details = document.createElement("div");

      const name = document.createElement("strong");

      name.textContent = session.name || "Untitled session";

      const meta = document.createElement("div");

      meta.className = "history-meta";

      const type = String(session.type || "timer");

      const date = new Date(session.completedAt);

      meta.textContent =
        `${type.charAt(0).toUpperCase() + type.slice(1)} · ` +
        date.toLocaleString();

      const duration = document.createElement("span");

      duration.className = "history-duration";

      duration.textContent = formatTime(Number(session.duration) || 0);

      details.append(name, meta);

      row.append(details, duration);

      container.append(row);
    });
  }

  $("clear-history").addEventListener("click", async () => {
    if (!history.length) return;

    const accepted = await askConfirmation(
      "Clear session history?",
      "All completed sessions will be permanently removed.",
    );

    if (!accepted) return;

    history = [];

    writeStorage(HISTORY_KEY, history);

    renderHistory();

    showToast("Session history cleared.");
  });

  /* Initialization */

  document.addEventListener("visibilitychange", () => {
    tick();
    updateNotificationSettings();
  });

  window.addEventListener("storage", (event) => {
    if (event.key === HISTORY_KEY || event.key === null) {
      const saved = readStorage(HISTORY_KEY, []);

      history = Array.isArray(saved) ? saved : [];

      renderHistory();
    }
  });

  $$(".tab").forEach((tab) => {
    tab.setAttribute("aria-pressed", String(tab.dataset.mode === mode));
  });

  updateNotificationSettings();
  renderHistory();
  reset();

  setInterval(tick, 100);

  console.info("[Daytime] Initialized.");
})();
