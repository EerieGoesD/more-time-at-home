// Runs in <head>, before the first paint, so the saved theme never flashes.
(function () {
  let t = "dark";
  try {
    t = localStorage.getItem("moretimeathome.theme") === "light" ? "light" : "dark";
  } catch {}
  document.documentElement.setAttribute("data-theme", t);
  const ua = navigator.userAgent;
  const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  const apple = ios || /Mac/.test(ua);
  // Android phones, tablets and Chromebooks: the Google Play build's layout.
  if (/Android/i.test(ua)) document.documentElement.classList.add("android");
  else document.documentElement.classList.add(ios ? "ios" : apple ? "mac" : "win");
})();
