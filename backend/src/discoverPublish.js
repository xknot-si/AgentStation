let publish = () => {};

export function setDiscoverPublisher(fn) {
  publish = typeof fn === "function" ? fn : () => {};
}

// Content changed: redraw the public snapshot.
export function touchDiscoverBoard() {
  publish();
}
