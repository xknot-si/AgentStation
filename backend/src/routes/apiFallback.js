// Unknown /api paths are still API responses: callers should never have to
// distinguish a JSON error from Express's default HTML 404 page.
export function apiNotFound(_req, res) {
  res.status(404).json({ error: "not_found" });
}
