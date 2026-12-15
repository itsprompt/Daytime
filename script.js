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
    if (!["timer", "stopwatch", "focus"].includes(nextMode)) {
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

    reset();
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
