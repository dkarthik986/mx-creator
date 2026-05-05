export async function loadSpecIndex() {
  const response = await fetch("/specs/index.json");
  if (!response.ok) {
    throw new Error("Unable to load spec index.");
  }
  return response.json();
}

export async function loadTextAsset(path) {
  const response = await fetch(`/${path}`);
  if (!response.ok) {
    throw new Error(`Unable to load ${path}`);
  }
  return response.text();
}
