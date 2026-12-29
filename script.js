(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const $$ = (selector) => [...document.querySelectorAll(selector)];

  const SETTINGS_KEY = "daytime.settings.v2";
  const HISTORY_KEY = "daytime.history.v1";

  /* PWA installation */

  let installPrompt = null;
  let installing = false;
  let installed = window.matchMedia("(display-mode: standalone)").matches;

  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    installPrompt = event;
    updateInstallButton();

    console.info("[Daytime::PWA] Installation available.");
  });

  window.addEventListener("appinstalled", () => {
    installed = true;
    installing = false;
    installPrompt = null;

    updateInstallButton();
    showToast("Daytime installed successfully.");
  });

  function updateInstallButton() {
    const button = $("install-button");

    if (!button) return;

    button.hidden = installed;
    button.disabled = installing;

    button.title = installPrompt ? "Install Daytime" : "Installation options";

    button.setAttribute("aria-label", "Install Daytime");
  }

  async function installApp() {
    if (installing) return;

    if (installed) {
      showToast("Daytime is already installed.");
      return;
    }

    if (!installPrompt) {
      const edge = navigator.userAgent.includes("Edg/");

      alert(
        edge
          ? "Open the Edge menu, select Apps, then Install this site as an app."
          : "Open the Chrome menu, select Cast, save and share, then Install page as app.",
      );

      console.warn("[Daytime::PWA] Native installation prompt unavailable.");

      return;
    }

    installing = true;
    updateInstallButton();

    const prompt = installPrompt;
    installPrompt = null;

    try {
      await prompt.prompt();

      const result = await prompt.userChoice;

      if (result.outcome === "accepted") {
        showToast("Installation accepted.");
      } else {
        showToast("Installation cancelled.");
      }

      console.info("[Daytime::PWA]", result.outcome);
    } catch (error) {
      console.error("[Daytime::PWA]", error);

      showToast("Unable to open installation dialog.");
    } finally {
      installing = false;
      updateInstallButton();
    }
  }

  async function registerServiceWorker() {
    if (!("serviceWorker" in navigator)) {
      console.warn("[Daytime::PWA] Service workers unavailable.");
      return;
    }

    if (!window.isSecureContext) {
      console.warn("[Daytime::PWA] HTTPS or localhost required.");
      return;
    }

    try {
      const registration = await navigator.serviceWorker.register("./sw.js", {
        scope: "./",
        updateViaCache: "none",
      });

      console.info(
        "[Daytime::PWA] Service worker registered.",
        registration.scope,
      );

      await registration.update();
    } catch (error) {
      console.error(
        "[Daytime::PWA] Service worker registration failed.",
        error,
      );
    }
  }

  /* Storage */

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

  /* Settings */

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

  /* Application state */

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

  let pipWindow = null;
  let pipOpening = false;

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
    const toast = $("toast");

    if (!toast) return;

    clearTimeout(toastTimeout);

    toast.textContent = message;
    toast.classList.add("visible");

    toastTimeout = setTimeout(() => {
      toast.classList.remove("visible");
    }, 3000);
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

    if ("serviceWorker" in navigator) {
      navigator.serviceWorker
        .getRegistration()
        .then((registration) => {
          return registration?.getNotifications({
            tag: "daytime-session",
          });
        })
        .then((notifications) => {
          notifications?.forEach((notification) => {
            notification.close();
          });
        })
        .catch(() => {});
    }
  }

  async function sendNotification(title, message) {
    if (!notificationsSupported() || Notification.permission !== "granted") {
      return;
    }

    const options = {
      body: message,
      icon: new URL("./favicon.svg", document.baseURI).href,
      tag: "daytime-session",
      silent: true,
    };

    try {
      if (activeNotification) {
        activeNotification.close();
      }

      const notification = new Notification(title, options);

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
    } catch (error) {
      try {
        const registration = await navigator.serviceWorker?.getRegistration();

        if (!registration?.active) {
          throw error;
        }

        await registration.showNotification(title, options);
      } catch (fallbackError) {
        console.warn("[Daytime::Notifications]", fallbackError);
      }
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

    void sendNotification(
      titles[type] || "Session complete",
      name
        ? `${name} — ${messages[type]}`
        : messages[type] || "Your session has finished.",
    );
  }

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

  /* Audio engine */

  async function initializeAudio() {
    try {
      const AudioEngine = window.AudioContext || window.webkitAudioContext;

      if (!AudioEngine) return false;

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
    if (!audioContext || volume <= 0) return;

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
        // Already stopped.
      }
    }

    activeSounds.clear();
  }

  function stopAlarm() {
    clearInterval(alarmInterval);
    alarmInterval = null;

    stopSounds();

    $("alarm-banner").hidden = true;

    renderPiP();
  }

  function startAlarm(repeating = true) {
    stopAlarm();

    $("alarm-banner").hidden = false;

    renderPiP();

    if (settings.ringtone === "silent" || settings.volume === 0) {
      return;
    }

    playRingtone();

    if (repeating) {
      alarmInterval = setInterval(() => playRingtone(), 2500);
    }
  }

  /* Rendering */

  function getProgress() {
    return sessionDuration > 0
      ? Math.min(100, Math.max(0, (1 - remaining / sessionDuration) * 100))
      : 0;
  }

  function getStartLabel() {
    if (running) return "Pause";
    if (started) return "Resume";

    if (mode === "stopwatch") {
      return "Start stopwatch";
    }

    if (mode === "focus") {
      return phase === "focus" ? "Start focus" : "Start break";
    }

    return "Start timer";
  }

  function render() {
    const value = mode === "stopwatch" ? currentElapsed() : remaining;

    $("display").textContent = formatTime(value, mode !== "stopwatch");

    $("session-name").textContent =
      settings.name.trim() || defaultSessionName();

    $("progress").style.width = `${getProgress()}%`;

    $("progress-container").hidden = mode === "stopwatch";

    document.title = running
      ? `${$("display").textContent} — Daytime`
      : completed
        ? "Session complete — Daytime"
        : "Daytime";

    renderPiP();
  }

  function updateControls() {
    $("start").textContent = getStartLabel();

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

    renderPiP();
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

  function toggleSession() {
    if (running) {
      pauseSession();
      return;
    }

    void initializeAudio();

    if (mode !== "stopwatch") {
      void requestNotificationPermission();
    }

    startSession();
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
        completedType === "focus"
          ? "Focus session complete."
          : "Break complete.",
      );
    }

    renderPiP();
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

  /* Timer modes */

  async function switchMode(nextMode) {
    if (!["timer", "stopwatch", "focus", "alarms", "world-clock"].includes(nextMode)) {
      return;
    }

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

    const timerContent = document.querySelector(".timer-content");
    const alarmsView = $("alarms-view");
    const worldClockView = $("world-clock-view");
    const isAlarms = mode === "alarms";
    const isWorldClock = mode === "world-clock";

    if (timerContent) timerContent.hidden = isAlarms || isWorldClock;
    if (alarmsView) alarmsView.hidden = !isAlarms;
    if (worldClockView) worldClockView.hidden = !isWorldClock;

    if (!isAlarms && !isWorldClock) {
      reset();
    }
  }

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

  function updateApplyButton() {
    $("apply-setup").textContent = $("auto-start").checked
      ? "Apply and start"
      : "Apply settings";
  }

  async function applySettings(event) {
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
  }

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

  function toggleSoundSelect() {
    const open = $("ringtone-options").hidden;

    $("ringtone-options").hidden = !open;

    $("ringtone-trigger").setAttribute("aria-expanded", String(open));
  }

  function updateVolume() {
    const value = $("volume").value;

    $("volume-value").textContent = `${value}%`;

    $("volume").style.setProperty("--range-fill", `${value}%`);
  }

  async function previewSound() {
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
  }

  /* Stopwatch */

  function addLap() {
    if (mode !== "stopwatch" || !running) {
      return;
    }

    laps.push(currentElapsed());
    renderLaps();
  }

  function finishStopwatch() {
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
  }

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

  async function clearHistory() {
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
  }

  /* Picture-in-Picture */

  function pipSupported() {
    return "documentPictureInPicture" in window;
  }

  function updatePiPButton() {
    const button = $("pip-button");

    if (!button) return;

    const active = Boolean(pipWindow && !pipWindow.closed);

    button.hidden = !pipSupported();
    button.disabled = pipOpening;

    button.setAttribute("aria-pressed", String(active));

    button.title = active ? "Close floating timer" : "Open floating timer";
  }

  function renderPiP() {
    if (!pipWindow || pipWindow.closed) return;

    const doc = pipWindow.document;

    const get = (id) => doc.getElementById(id);

    if (!get("pip-display")) return;

    const value = mode === "stopwatch" ? currentElapsed() : remaining;

    get("pip-display").textContent = formatTime(value, mode !== "stopwatch");

    get("pip-session").textContent =
      settings.name.trim() || defaultSessionName();

    get("pip-mode").textContent =
      mode === "focus"
        ? phase === "focus"
          ? "Focus"
          : "Break"
        : mode === "stopwatch"
          ? "Stopwatch"
          : "Timer";

    get("pip-start").textContent = getStartLabel();

    get("pip-progress").style.width = `${getProgress()}%`;

    get("pip-progress-track").hidden = mode === "stopwatch";

    get("pip-lap").hidden = mode !== "stopwatch";
    get("pip-lap").disabled = !running;

    get("pip-finish").hidden = mode !== "stopwatch";
    get("pip-finish").disabled = !started;

    const pipMusic = get("pip-music");
    if (pipMusic) {
      pipMusic.textContent = getMusicLabel();
    }

    get("pip-alarm").hidden = $("alarm-banner").hidden;
  }

  async function togglePiP() {
    if (!pipSupported()) {
      showToast("Floating timer is unavailable.");
      return;
    }

    if (pipOpening) return;

    if (pipWindow && !pipWindow.closed) {
      pipWindow.close();
      return;
    }

    pipOpening = true;
    updatePiPButton();

    try {
      const floatingWindow =
        await window.documentPictureInPicture.requestWindow({
          width: 360,
          height: 280,
        });

      pipWindow = floatingWindow;

      const doc = floatingWindow.document;

      doc.title = "Daytime";

      const style = doc.createElement("style");

      style.textContent = `
        * {
          box-sizing: border-box;
        }

        [hidden] {
          display: none !important;
        }

        html {
          color-scheme: light;
        }

        body {
          margin: 0;
          background: #f7f6f2;
          color: #302f2b;
          font-family: "Segoe UI", Arial, sans-serif;
          -webkit-font-smoothing: antialiased;
        }

        .pip-shell {
          min-height: 100vh;
          padding: 18px;
          display: flex;
          flex-direction: column;
          justify-content: center;
          gap: 13px;
        }

        .pip-header {
          display: flex;
          justify-content: space-between;
          align-items: center;
        }

        .pip-brand {
          display: flex;
          align-items: center;
          gap: 8px;
          font-size: 13px;
          font-weight: 600;
        }

        .pip-brand svg {
          width: 18px;
          height: 18px;
        }

        #pip-mode {
          font-size: 12px;
          color: #94918a;
        }

        #pip-session {
          text-align: center;
          color: #77756e;
          font-size: 13px;
          overflow-wrap: anywhere;
        }

        #pip-display {
          text-align: center;
          font-size: clamp(32px, 15vw, 64px);
          font-weight: 500;
          letter-spacing: -2px;
          line-height: 1.15;
          font-variant-numeric: tabular-nums;
        }

        #pip-progress-track {
          height: 5px;
          border-radius: 10px;
          background: #e3e0d9;
          overflow: hidden;
        }

        #pip-progress {
          height: 100%;
          width: 0%;
          background: #393d34;
          border-radius: inherit;
          transition: width 100ms linear;
        }

        .pip-controls {
          display: flex;
          justify-content: center;
          flex-wrap: wrap;
          gap: 8px;
        }

        button {
          appearance: none;
          border: 1px solid #e3e0d9;
          border-radius: 8px;
          padding: 9px 14px;
          background: #ffffff;
          color: #302f2b;
          font: inherit;
          font-size: 12px;
          cursor: pointer;
          transition: background 150ms;
        }

        button:hover {
          background: #eeece6;
        }

        button:active {
          transform: scale(0.98);
        }

        button:disabled {
          opacity: 0.45;
          cursor: default;
        }

        #pip-start {
          background: #393d34;
          color: #ffffff;
          border-color: #393d34;
        }

        #pip-start:hover {
          background: #4b5144;
        }

        #pip-alarm {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          padding: 10px;
          background: #ffffff;
          border: 1px solid #e3e0d9;
          border-radius: 8px;
          font-size: 12px;
        }
      `;

      doc.head.appendChild(style);

      doc.body.innerHTML = `
        <main class="pip-shell">
          <header class="pip-header">
            <div class="pip-brand">
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.7"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <circle cx="12" cy="12" r="9"></circle>
                <path d="M12 7v5l3 2"></path>
              </svg>
              <span>Daytime</span>
            </div>

            <span id="pip-mode">Timer</span>
          </header>

          <div id="pip-session"></div>

          <div id="pip-display">00:00:00</div>

          <div id="pip-progress-track">
            <div id="pip-progress"></div>
          </div>

          <div class="pip-controls">
            <button id="pip-start" type="button">
              Start timer
            </button>

            <button id="pip-reset" type="button">
              Reset
            </button>

            <button id="pip-lap" type="button" hidden>
              Lap
            </button>

            <button id="pip-finish" type="button" hidden>
              Finish
            </button>

            <button id="pip-music" type="button">
              Start music
            </button>
          </div>

          <div id="pip-alarm" hidden>
            <strong>Session complete.</strong>

            <button id="pip-silence" type="button">
              Dismiss
            </button>
          </div>
        </main>
      `;

      doc.getElementById("pip-start").addEventListener("click", toggleSession);

      doc.getElementById("pip-reset").addEventListener("click", reset);

      doc.getElementById("pip-lap").addEventListener("click", addLap);

      doc
        .getElementById("pip-finish")
        .addEventListener("click", finishStopwatch);

      doc.getElementById("pip-music").addEventListener("click", () => {
        void toggleMusic();
      });

      doc.getElementById("pip-silence").addEventListener("click", () => {
        stopAlarm();
        closeNotification();
      });

      floatingWindow.addEventListener(
        "pagehide",
        () => {
          if (pipWindow === floatingWindow) {
            pipWindow = null;
          }

          updatePiPButton();
        },
        {
          once: true,
        },
      );

      renderPiP();

      console.info("[Daytime::PiP] Floating timer opened.");
    } catch (error) {
      console.error("[Daytime::PiP]", error);

      if (pipWindow && !pipWindow.closed) {
        pipWindow.close();
      }

      pipWindow = null;

      showToast("Unable to open floating timer.");
    } finally {
      pipOpening = false;
      updatePiPButton();
    }
  }

  /* Event listeners */

  function bindEvents() {
    $("install-button")?.addEventListener("click", installApp);

    $("pip-button")?.addEventListener("click", togglePiP);

    $("start").addEventListener("click", toggleSession);

    $("reset").addEventListener("click", reset);

    $("lap").addEventListener("click", addLap);

    $("finish").addEventListener("click", finishStopwatch);

    $("silence").addEventListener("click", () => {
      stopAlarm();
      closeNotification();
    });

    $("enable-notifications")?.addEventListener("click", () =>
      requestNotificationPermission(true),
    );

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

    $$(".tab").forEach((tab) => {
      tab.addEventListener("click", () => {
        void switchMode(tab.dataset.mode);
      });
    });

    $$("[data-duration]").forEach((button) => {
      button.addEventListener("click", () => {
        if (started) return;

        settings.duration = clamp(button.dataset.duration, 1, 359999);

        writeStorage(SETTINGS_KEY, settings);

        reset();
      });
    });

    $("setup-button").addEventListener("click", openSetup);

    $("close-setup").addEventListener("click", closeSetup);

    $("cancel-setup").addEventListener("click", closeSetup);

    setupDialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      closeSetup();
    });

    $("auto-start").addEventListener("change", updateApplyButton);

    $("setup-form").addEventListener("submit", applySettings);

    $$("[data-step]").forEach((button) => {
      button.addEventListener("click", () => {
        const input = $(button.dataset.step);

        if (!input) return;

        const change = Number(button.dataset.change);

        input.value = clamp(
          Number(input.value) + change,
          Number(input.min),
          Number(input.max),
        );
      });
    });

    $("ringtone-trigger").addEventListener("click", toggleSoundSelect);

    $$("[data-sound]").forEach((button) => {
      button.addEventListener("click", () => {
        if (!Object.hasOwn(soundNames, button.dataset.sound)) {
          return;
        }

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

    $("volume").addEventListener("input", updateVolume);

    $("preview-sound").addEventListener("click", previewSound);

    $("clear-history").addEventListener("click", clearHistory);

    window.addEventListener("focus", () => {
      tick();
      updateNotificationSettings();
      updateInstallButton();
    });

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

    window
      .matchMedia("(display-mode: standalone)")
      .addEventListener("change", (event) => {
        installed = event.matches;
        updateInstallButton();
      });
  }

  /* Music player */

  const MUSIC_STORAGE_KEY = "daytime.music.v1";

  const musicState = {
    playing: false,
    hasStarted: false,
    genre: "chill",
    volume: 60,
    step: 0,
    timerId: null,
    gainNode: null,
    ...readStorage(MUSIC_STORAGE_KEY, {}),
  };

  function saveMusicState() {
    writeStorage(MUSIC_STORAGE_KEY, {
      genre: musicState.genre,
      volume: musicState.volume,
    });
  }

  function ensureMusicGain() {
    if (!audioContext) return null;
    if (!musicState.gainNode) {
      musicState.gainNode = audioContext.createGain();
      musicState.gainNode.connect(audioContext.destination);
    }
    const level = Math.max(0, Math.min(1, musicState.volume / 100));
    musicState.gainNode.gain.setTargetAtTime(level, audioContext.currentTime, 0.03);
    return musicState.gainNode;
  }

  function playMusicNote(freq, duration, type = "sine", gainScale = 0.25, delay = 0) {
    if (!audioContext || !musicState.gainNode) return;
    const now = audioContext.currentTime + delay;
    const osc = audioContext.createOscillator();
    const env = audioContext.createGain();

    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);

    env.gain.setValueAtTime(0.0001, now);
    env.gain.exponentialRampToValueAtTime(gainScale, now + 0.02);
    env.gain.exponentialRampToValueAtTime(0.0001, now + duration);

    osc.connect(env);
    env.connect(musicState.gainNode);

    osc.start(now);
    osc.stop(now + duration + 0.02);
  }

  function playKick(delay = 0) {
    if (!audioContext || !musicState.gainNode) return;
    const now = audioContext.currentTime + delay;
    const osc = audioContext.createOscillator();
    const env = audioContext.createGain();

    osc.type = "sine";
    osc.frequency.setValueAtTime(140, now);
    osc.frequency.exponentialRampToValueAtTime(42, now + 0.12);

    env.gain.setValueAtTime(0.55, now);
    env.gain.exponentialRampToValueAtTime(0.001, now + 0.18);

    osc.connect(env);
    env.connect(musicState.gainNode);
    osc.start(now);
    osc.stop(now + 0.2);
  }

  function playHiHat(delay = 0, gainScale = 0.08) {
    if (!audioContext || !musicState.gainNode) return;
    const bufferSize = audioContext.sampleRate * 0.04;
    const buffer = audioContext.createBuffer(1, bufferSize, audioContext.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < bufferSize; i++) {
      data[i] = Math.random() * 2 - 1;
    }

    const noise = audioContext.createBufferSource();
    noise.buffer = buffer;

    const filter = audioContext.createBiquadFilter();
    filter.type = "highpass";
    filter.frequency.value = 6500;

    const env = audioContext.createGain();
    const now = audioContext.currentTime + delay;
    env.gain.setValueAtTime(gainScale, now);
    env.gain.exponentialRampToValueAtTime(0.001, now + 0.04);

    noise.connect(filter);
    filter.connect(env);
    env.connect(musicState.gainNode);
    noise.start(now);
  }

  function stepMusic() {
    if (!musicState.playing) return;
    ensureMusicGain();
    const s = musicState.step;

    if (musicState.genre === "disco") {
      // 118 BPM 16th-note groove
      const bassNotes = [110, 110, 220, 110, 130.81, 130.81, 261.63, 146.83];
      if (s % 4 === 0) playKick();
      if (s % 4 === 2) playHiHat(0, 0.12);
      if (s % 2 === 1) playHiHat(0, 0.05);

      const bass = bassNotes[Math.floor(s / 2) % bassNotes.length];
      if (s % 2 === 0) {
        playMusicNote(bass, 0.16, "sawtooth", 0.14);
      }
      if (s % 8 === 2 || s % 8 === 6) {
        [440, 523.25, 659.25].forEach((n) => playMusicNote(n, 0.12, "triangle", 0.09));
      }
    } else if (musicState.genre === "chill") {
      // 75 BPM 8th-note lo-fi chords
      const chords = [
        [261.63, 329.63, 392.0, 493.88], // Cmaj7
        [220.0, 261.63, 329.63, 392.0],  // Am7
        [174.61, 220.0, 261.63, 349.23], // Fmaj7
        [196.0, 246.94, 293.66, 392.0],  // G6
      ];
      if (s % 8 === 0) {
        const chord = chords[Math.floor(s / 8) % chords.length];
        chord.forEach((n, idx) => playMusicNote(n, 2.2, "sine", 0.1, idx * 0.03));
      }
      if (s % 4 === 0) playKick();
      if (s % 8 === 4) playHiHat(0, 0.06);
    } else if (musicState.genre === "work") {
      // 100 BPM steady focus arpeggio
      const arp = [261.63, 329.63, 392.0, 523.25, 392.0, 329.63, 293.66, 392.0];
      const note = arp[s % arp.length];
      playMusicNote(note, 0.28, "triangle", 0.14);
      if (s % 4 === 0) playMusicNote(130.81, 0.45, "sine", 0.16);
    } else if (musicState.genre === "relax") {
      // 55 BPM ambient pad + gentle chimes
      const pads = [
        [220.0, 277.18, 329.63],
        [196.0, 246.94, 293.66],
        [174.61, 220.0, 261.63],
      ];
      if (s % 4 === 0) {
        const pad = pads[Math.floor(s / 4) % pads.length];
        pad.forEach((n) => playMusicNote(n, 4.0, "sine", 0.09));
      }
      const chimes = [523.25, 587.33, 659.25, 783.99, 880.0];
      if (s % 3 === 1) {
        const chime = chimes[s % chimes.length];
        playMusicNote(chime, 1.8, "sine", 0.07);
      }
    } else if (musicState.genre === "lofi") {
      // 72 BPM Lo-Fi Beats
      const chords = [
        [293.66, 349.23, 440.0, 523.25], // Dm7
        [246.94, 293.66, 349.23, 440.0], // Bm7b5
        [261.63, 329.63, 392.0, 493.88], // Cmaj7
      ];
      if (s % 8 === 0) {
        const chord = chords[Math.floor(s / 8) % chords.length];
        chord.forEach((n, i) => playMusicNote(n, 2.5, "triangle", 0.08, i * 0.04));
      }
      if (s % 4 === 0) playKick();
      if (s % 4 === 2) playHiHat(0, 0.07);
    } else if (musicState.genre === "jazz") {
      // 85 BPM Late Night Jazz
      const walkingBass = [130.81, 164.81, 196.0, 220.0, 174.61, 220.0, 261.63, 196.0];
      playMusicNote(walkingBass[s % walkingBass.length], 0.35, "sine", 0.18);
      if (s % 4 === 1) {
        [329.63, 392.0, 493.88, 587.33].forEach((n) => playMusicNote(n, 0.45, "triangle", 0.07));
      }
      if (s % 2 === 0) playHiHat(0, 0.05);
    } else if (musicState.genre === "synthwave") {
      // 105 BPM Synthwave
      const bass = [110, 110, 110, 110, 87.31, 87.31, 98.0, 98.0];
      playMusicNote(bass[Math.floor(s / 2) % bass.length], 0.22, "sawtooth", 0.13);
      if (s % 4 === 0) playKick();
      if (s % 4 === 2) playHiHat(0, 0.1);
      if (s % 8 === 0 || s % 8 === 3 || s % 8 === 6) {
        const lead = [440, 523.25, 659.25, 587.33];
        playMusicNote(lead[s % lead.length], 0.3, "sawtooth", 0.08);
      }
    } else if (musicState.genre === "ambient") {
      // 48 BPM Deep Ambient
      const drones = [
        [130.81, 196.0, 261.63],
        [146.83, 220.0, 293.66],
      ];
      if (s % 4 === 0) {
        const d = drones[Math.floor(s / 4) % drones.length];
        d.forEach((n) => playMusicNote(n, 4.8, "sine", 0.1));
      }
    } else if (musicState.genre === "acoustic") {
      // 92 BPM Acoustic Folk
      const pluck = [196.0, 246.94, 293.66, 392.0, 293.66, 246.94];
      playMusicNote(pluck[s % pluck.length], 0.4, "triangle", 0.15);
      if (s % 6 === 0) playMusicNote(98.0, 0.8, "sine", 0.16);
    } else if (musicState.genre === "rain") {
      // 65 BPM Rainy Day
      playHiHat(0, 0.035);
      if (s % 6 === 0) {
        const keys = [329.63, 392.0, 493.88, 523.25];
        playMusicNote(keys[(s / 6) % keys.length], 2.0, "sine", 0.09);
      }
    } else if (musicState.genre === "classical") {
      // 80 BPM Classical Piano
      const alberti = [261.63, 392.0, 329.63, 392.0, 293.66, 440.0, 349.23, 440.0];
      playMusicNote(alberti[s % alberti.length], 0.35, "sine", 0.15);
      if (s % 8 === 0) playMusicNote(523.25, 0.9, "sine", 0.12);
    } else if (musicState.genre === "bossa") {
      // 110 BPM Bossa Nova
      if (s % 8 === 0 || s % 8 === 3 || s % 8 === 6) playKick();
      if (s % 2 === 0) playHiHat(0, 0.06);
      if (s % 8 === 0 || s % 8 === 4) {
        [261.63, 329.63, 392.0, 493.88].forEach((n) => playMusicNote(n, 0.45, "triangle", 0.08));
      }
    } else if (musicState.genre === "meditation") {
      // 45 BPM Meditation Bowls
      if (s % 4 === 0) {
        const bowls = [256.0, 288.0, 384.0];
        const freq = bowls[(s / 4) % bowls.length];
        playMusicNote(freq, 4.5, "sine", 0.14);
        playMusicNote(freq * 2, 3.0, "sine", 0.05);
      }
    } else if (musicState.genre === "upbeat") {
      // 122 BPM Upbeat Pop
      const notes = [261.63, 329.63, 392.0, 523.25];
      if (s % 4 === 0) playKick();
      if (s % 4 === 2) playHiHat(0, 0.11);
      playMusicNote(notes[s % notes.length], 0.18, "triangle", 0.13);
    }

    musicState.step = (s + 1) % 64;
  }

  function getGenreIntervalMs(genre) {
    switch (genre) {
      case "disco":
        return 127;
      case "chill":
        return 400;
      case "work":
        return 300;
      case "relax":
        return 1090;
      case "lofi":
        return 416;
      case "jazz":
        return 352;
      case "synthwave":
        return 285;
      case "ambient":
        return 1250;
      case "acoustic":
        return 326;
      case "rain":
        return 461;
      case "classical":
        return 375;
      case "bossa":
        return 272;
      case "meditation":
        return 1333;
      case "upbeat":
        return 245;
      default:
        return 400;
    }
  }

  function startMusicLoop() {
    clearInterval(musicState.timerId);
    musicState.step = 0;
    stepMusic();
    musicState.timerId = setInterval(stepMusic, getGenreIntervalMs(musicState.genre));
  }

  function getMusicLabel() {
    if (musicState.playing) return "Pause music";
    return musicState.hasStarted ? "Resume music" : "Start music";
  }

  function renderMusicUI() {
    const mainToggleBtn = $("main-music-toggle");
    const eqBars = $("eq-bars");
    const nowPlaying = $("music-now-playing");
    const volumeInput = $("music-volume");

    if (mainToggleBtn) {
      mainToggleBtn.textContent = getMusicLabel();
    }
    if (eqBars) {
      eqBars.classList.toggle("playing", musicState.playing);
    }
    if (nowPlaying) {
      const label = musicState.genre.charAt(0).toUpperCase() + musicState.genre.slice(1);
      nowPlaying.textContent = musicState.playing ? `Playing · ${label}` : "Paused";
    }
    if (volumeInput) {
      volumeInput.value = String(musicState.volume);
    }

    $$(".genre-pill").forEach((pill) => {
      const active = pill.dataset.genre === musicState.genre;
      pill.classList.toggle("active", active);
      pill.setAttribute("aria-pressed", String(active));
    });

    renderPiP();
  }

  async function toggleMusic() {
    if (musicState.playing) {
      musicState.playing = false;
      clearInterval(musicState.timerId);
      musicState.timerId = null;
      renderMusicUI();
      return;
    }

    const ready = await initializeAudio();
    if (!ready) {
      showToast("Audio is unavailable in this browser.");
      return;
    }

    musicState.playing = true;
    musicState.hasStarted = true;
    startMusicLoop();
    renderMusicUI();
  }

  function stopMusicPreview() {
    if (!musicState.hasStarted) {
      musicState.playing = false;
      clearInterval(musicState.timerId);
      musicState.timerId = null;
    }
    const stopBtn = $("music-preview-stop");
    if (stopBtn) stopBtn.hidden = true;
    renderMusicUI();
  }

  async function previewMusicGenre(genre) {
    setMusicGenre(genre);
    if (musicState.playing) return;

    const ready = await initializeAudio();
    if (!ready) return;

    clearInterval(musicState.timerId);
    musicState.playing = true;
    startMusicLoop();

    const stopBtn = $("music-preview-stop");
    if (stopBtn) stopBtn.hidden = false;
  }

  function setMusicGenre(genre) {
    musicState.genre = genre;
    saveMusicState();
    if (musicState.playing) {
      startMusicLoop();
    }
    renderMusicUI();
  }

  /* Alarms */

  const ALARM_RINGTONE_LABELS = {
    sunrise: "Sunrise Harp",
    rooster: "Morning Call",
    radar: "Radar Sweep",
    marimba: "Marimba Wake",
    urgent: "Urgent Beep",
  };

  function playAlarmRingtone(ringtone = "sunrise") {
    const play = (freq, dur, offset = 0, type = "sine") => {
      tone(freq, dur, offset, type, Math.max(settings.volume, 70));
    };

    switch (ringtone) {
      case "sunrise":
        [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => play(f, 0.55, i * 0.14, "sine"));
        break;
      case "rooster":
        play(783.99, 0.18, 0, "triangle");
        play(987.77, 0.18, 0.2, "triangle");
        play(1174.66, 0.35, 0.4, "triangle");
        play(1567.98, 0.5, 0.78, "triangle");
        break;
      case "radar":
        for (let i = 0; i < 3; i++) {
          play(1320, 0.15, i * 0.25, "sine");
        }
        break;
      case "marimba":
        [440, 554.37, 659.25, 554.37, 880].forEach((f, i) => play(f, 0.25, i * 0.15, "triangle"));
        break;
      case "urgent":
        for (let i = 0; i < 4; i++) {
          play(1480, 0.1, i * 0.16, "square");
        }
        break;
      default:
        playRingtone();
    }
  }

  const ALARMS_STORAGE_KEY = "daytime.alarms.v1";
  let alarms = readStorage(ALARMS_STORAGE_KEY, []);
  let activeAlarmTimer = null;
  let snoozedAlarm = null;

  function saveAlarms() {
    writeStorage(ALARMS_STORAGE_KEY, alarms);
  }

  function renderAlarms() {
    const list = $("alarms-list");
    if (!list) return;

    if (alarms.length === 0) {
      list.innerHTML = `<p class="empty-state">No alarms set.</p>`;
      return;
    }

    const sorted = [...alarms].sort((a, b) => a.time.localeCompare(b.time));
    list.innerHTML = "";

    for (const alarm of sorted) {
      const item = document.createElement("div");
      item.className = `alarm-item${alarm.enabled ? "" : " disabled"}`;

      const info = document.createElement("div");
      info.className = "alarm-info";

      const timeEl = document.createElement("span");
      timeEl.className = "alarm-time-display";
      timeEl.textContent = alarm.time;

      const meta = document.createElement("span");
      meta.className = "alarm-meta";
      const labelText = alarm.label ? alarm.label : "Alarm";
      const ringtoneLabel = ALARM_RINGTONE_LABELS[alarm.ringtone] || "Sunrise Harp";
      meta.textContent = `${labelText} · ${ringtoneLabel} · ${alarm.repeat ? "Daily" : "Once"}`;

      info.append(timeEl, meta);

      const actions = document.createElement("div");
      actions.className = "alarm-actions";

      const toggleBtn = document.createElement("button");
      toggleBtn.type = "button";
      toggleBtn.className = "button subtle";
      toggleBtn.textContent = alarm.enabled ? "On" : "Off";
      toggleBtn.addEventListener("click", () => {
        alarm.enabled = !alarm.enabled;
        alarm.lastTriggeredDate = null;
        saveAlarms();
        renderAlarms();
      });

      const deleteBtn = document.createElement("button");
      deleteBtn.type = "button";
      deleteBtn.className = "button subtle";
      deleteBtn.textContent = "Delete";
      deleteBtn.addEventListener("click", () => {
        alarms = alarms.filter((a) => a.id !== alarm.id);
        saveAlarms();
        renderAlarms();
      });

      actions.append(toggleBtn, deleteBtn);
      item.append(info, actions);
      list.appendChild(item);
    }
  }

  async function triggerScheduledAlarm(title, timeText, ringtone = "sunrise") {
    const banner = $("alarm-ringing-banner");
    const titleEl = $("alarm-ringing-title");
    const timeEl = $("alarm-ringing-time");

    if (titleEl) titleEl.textContent = title || "Alarm";
    if (timeEl) timeEl.textContent = `Scheduled for ${timeText}`;
    if (banner) {
      banner.dataset.ringtone = ringtone;
      banner.hidden = false;
    }

    await initializeAudio();
    clearInterval(activeAlarmTimer);
    playAlarmRingtone(ringtone);
    activeAlarmTimer = setInterval(() => playAlarmRingtone(ringtone), 2200);

    if ("Notification" in window && Notification.permission === "granted") {
      new Notification(title || "Daytime Alarm", {
        body: `Alarm for ${timeText}`,
        icon: "favicon.svg",
      });
    }
  }

  function dismissScheduledAlarm() {
    clearInterval(activeAlarmTimer);
    activeAlarmTimer = null;
    stopSounds();
    const banner = $("alarm-ringing-banner");
    if (banner) banner.hidden = true;
  }

  function snoozeScheduledAlarm() {
    const titleEl = $("alarm-ringing-title");
    const banner = $("alarm-ringing-banner");
    const label = titleEl ? titleEl.textContent : "Alarm";
    const ringtone = banner?.dataset.ringtone || "sunrise";
    dismissScheduledAlarm();
    snoozedAlarm = {
      label,
      ringtone,
      triggerAt: Date.now() + 5 * 60 * 1000,
    };
    showToast("Alarm snoozed for 5 minutes.");
  }

  function checkAlarms() {
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, "0");
    const mm = String(now.getMinutes()).padStart(2, "0");
    const currentTime = `${hh}:${mm}`;
    const todayStr = now.toISOString().slice(0, 10);

    if (snoozedAlarm && Date.now() >= snoozedAlarm.triggerAt) {
      const { label, ringtone } = snoozedAlarm;
      snoozedAlarm = null;
      void triggerScheduledAlarm(`${label} (Snoozed)`, currentTime, ringtone);
    }

    let changed = false;
    for (const alarm of alarms) {
      if (!alarm.enabled) continue;
      if (alarm.time === currentTime && alarm.lastTriggeredDate !== todayStr) {
        alarm.lastTriggeredDate = todayStr;
        if (!alarm.repeat) {
          alarm.enabled = false;
        }
        changed = true;
        void triggerScheduledAlarm(alarm.label || "Alarm", alarm.time, alarm.ringtone);
      }
    }

    if (changed) {
      saveAlarms();
      renderAlarms();
    }
  }

  function initMusicAndAlarms() {
    renderMusicUI();
    renderAlarms();

    $("main-music-toggle")?.addEventListener("click", () => {
      void toggleMusic();
    });

    $$(".genre-pill").forEach((pill) => {
      pill.addEventListener("click", () => {
        void previewMusicGenre(pill.dataset.genre);
      });
    });

    $("music-preview-stop")?.addEventListener("click", stopMusicPreview);

    let alarmPreviewInterval = null;
    $("alarm-ringtone-preview")?.addEventListener("click", async () => {
      const ringtone = $("alarm-ringtone")?.value || "sunrise";
      const ready = await initializeAudio();
      if (!ready) {
        showToast("Audio is unavailable in this browser.");
        return;
      }
      stopSounds();
      clearInterval(alarmPreviewInterval);
      playAlarmRingtone(ringtone);
      alarmPreviewInterval = setInterval(() => playAlarmRingtone(ringtone), 2200);
      const stopBtn = $("alarm-ringtone-stop");
      if (stopBtn) stopBtn.hidden = false;
    });

    $("alarm-ringtone-stop")?.addEventListener("click", () => {
      clearInterval(alarmPreviewInterval);
      alarmPreviewInterval = null;
      stopSounds();
      const stopBtn = $("alarm-ringtone-stop");
      if (stopBtn) stopBtn.hidden = true;
    });

    $("music-volume")?.addEventListener("input", (event) => {
      musicState.volume = clamp(event.target.value, 0, 100);
      saveMusicState();
      if (musicState.playing) {
        ensureMusicGain();
      }
    });

    $("alarm-form")?.addEventListener("submit", (event) => {
      event.preventDefault();
      const timeInput = $("alarm-time");
      const labelInput = $("alarm-label");
      const ringtoneInput = $("alarm-ringtone");
      const repeatInput = $("alarm-repeat");

      if (!timeInput || !timeInput.value) return;

      alarms.push({
        id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        time: timeInput.value,
        label: labelInput ? labelInput.value.trim() : "",
        ringtone: ringtoneInput ? ringtoneInput.value : "sunrise",
        repeat: repeatInput ? repeatInput.checked : false,
        enabled: true,
        lastTriggeredDate: null,
      });

      saveAlarms();
      renderAlarms();

      if (labelInput) labelInput.value = "";
      showToast(`Alarm set for ${timeInput.value}.`);
    });

    $("alarm-dismiss")?.addEventListener("click", dismissScheduledAlarm);
    $("alarm-snooze")?.addEventListener("click", snoozeScheduledAlarm);

    setInterval(() => {
      checkAlarms();
      updateWorldClockTimes();
    }, 1000);
  }

  /* World Clock */

  const WORLD_CLOCK_KEY = "daytime.worldclock.v1";
  const DEFAULT_CITIES = [
    { tz: "Europe/London", label: "London" },
    { tz: "America/New_York", label: "New York" },
    { tz: "Asia/Tokyo", label: "Tokyo" },
  ];
  let worldClocks = readStorage(WORLD_CLOCK_KEY, DEFAULT_CITIES);

  function saveWorldClocks() {
    writeStorage(WORLD_CLOCK_KEY, worldClocks);
  }

  function formatCityTime(tz) {
    const now = new Date();
    const time = new Intl.DateTimeFormat(undefined, {
      timeZone: tz,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).format(now);
    const date = new Intl.DateTimeFormat(undefined, {
      timeZone: tz,
      weekday: "short",
      month: "short",
      day: "numeric",
    }).format(now);
    return { time, date };
  }

  function renderWorldClock() {
    const list = $("world-clock-list");
    if (!list) return;

    if (worldClocks.length === 0) {
      list.innerHTML = `<p class="empty-state">No cities added.</p>`;
      return;
    }

    list.innerHTML = "";
    for (const city of worldClocks) {
      const { time, date } = formatCityTime(city.tz);
      const item = document.createElement("div");
      item.className = "world-clock-item";
      item.dataset.tz = city.tz;

      const left = document.createElement("div");
      const nameEl = document.createElement("div");
      nameEl.className = "world-clock-city";
      nameEl.textContent = city.label;

      const dateEl = document.createElement("div");
      dateEl.className = "world-clock-date";
      dateEl.textContent = date;
      left.append(nameEl, dateEl);

      const right = document.createElement("div");
      right.className = "world-clock-right";

      const timeEl = document.createElement("span");
      timeEl.className = "world-clock-time";
      timeEl.textContent = time;

      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "button subtle";
      removeBtn.textContent = "Remove";
      removeBtn.addEventListener("click", () => {
        worldClocks = worldClocks.filter((c) => c.tz !== city.tz);
        saveWorldClocks();
        renderWorldClock();
      });

      right.append(timeEl, removeBtn);
      item.append(left, right);
      list.appendChild(item);
    }
  }

  function updateWorldClockTimes() {
    if (mode !== "world-clock") return;
    $$(".world-clock-item").forEach((item) => {
      const tz = item.dataset.tz;
      if (!tz) return;
      const { time, date } = formatCityTime(tz);
      const timeEl = item.querySelector(".world-clock-time");
      const dateEl = item.querySelector(".world-clock-date");
      if (timeEl) timeEl.textContent = time;
      if (dateEl) dateEl.textContent = date;
    });
  }

  function initWorldClock() {
    const input = $("world-clock-input");
    const suggestions = $("world-clock-suggestions");
    const allCities = [];

    if (typeof Intl.supportedValuesOf === "function") {
      for (const tz of Intl.supportedValuesOf("timeZone")) {
        const parts = tz.split("/");
        const city = parts[parts.length - 1].replace(/_/g, " ");
        const region = parts.slice(0, -1).join(" / ").replace(/_/g, " ");
        allCities.push({ tz, label: city, region, search: `${city} ${region}`.toLowerCase() });
      }
    }

    function addCity(cityObj) {
      if (worldClocks.some((c) => c.tz === cityObj.tz)) {
        showToast("City already added.");
        return;
      }
      worldClocks.push({ tz: cityObj.tz, label: cityObj.label });
      saveWorldClocks();
      renderWorldClock();
      if (input) input.value = "";
      if (suggestions) suggestions.hidden = true;
    }

    function renderSuggestions(query) {
      if (!suggestions) return;
      const q = query.trim().toLowerCase();
      const matches = (q
        ? allCities.filter((c) => c.search.includes(q))
        : allCities
      ).slice(0, 30);

      if (matches.length === 0) {
        suggestions.hidden = true;
        return;
      }

      suggestions.innerHTML = "";
      for (const c of matches) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "world-clock-suggestion";
        btn.innerHTML = `<span>${c.label}</span><span class="world-clock-suggestion-region">${c.region}</span>`;
        btn.addEventListener("mousedown", (e) => {
          e.preventDefault();
          addCity(c);
        });
        suggestions.appendChild(btn);
      }
      suggestions.hidden = false;
    }

    input?.addEventListener("focus", () => renderSuggestions(input.value));
    input?.addEventListener("input", () => renderSuggestions(input.value));
    input?.addEventListener("blur", () => {
      setTimeout(() => {
        if (suggestions) suggestions.hidden = true;
      }, 120);
    });

    renderWorldClock();
    $("world-clock-form")?.addEventListener("submit", (event) => {
      event.preventDefault();
      if (!input || !input.value.trim()) return;
      const q = input.value.trim().toLowerCase();
      const match = allCities.find((c) => c.search.includes(q));
      if (!match) {
        showToast("City not found. Choose one from the list.");
        return;
      }
      addCity(match);
    });
  }

  /* Initialization */

  function initialize() {
    bindEvents();

    $$(".tab").forEach((tab) => {
      tab.setAttribute("aria-pressed", String(tab.dataset.mode === mode));
    });

    updateInstallButton();
    updatePiPButton();

    updateNotificationSettings();
    renderHistory();
    initMusicAndAlarms();
    initWorldClock();

    reset();

    setInterval(tick, 100);

    void registerServiceWorker();

    console.info("[Daytime] Initialized.");
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initialize, { once: true });
  } else {
    initialize();
  }
})();
