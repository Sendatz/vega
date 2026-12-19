try {
  const prefs = JSON.parse(localStorage.getItem("vega.prefs.v1") ?? "null");
  const choice = prefs?.theme ?? localStorage.getItem("vega.theme");
  document.documentElement.dataset.theme = ["light", "dark"].includes(choice)
    ? choice
    : "system";
} catch {
  document.documentElement.dataset.theme = "system";
}
