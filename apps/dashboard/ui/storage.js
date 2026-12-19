export function readStorage(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writeStorage(key, value) {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

export function readObject(key) {
  try {
    const value = JSON.parse(readStorage(key));
    return value && typeof value === "object" && !Array.isArray(value)
      ? value
      : {};
  } catch {
    return {};
  }
}

export function writeObject(key, value) {
  writeStorage(key, JSON.stringify(value));
}

export function removeStorage(key) {
  try {
    localStorage.removeItem(key);
  } catch {}
}
