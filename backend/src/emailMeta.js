// 邮件投稿在 intel.detail 里带的发件信息。写入时（邮件轮询）与读取时（Editor Agent、
// 终审落库）都要用同一套形状；单独放一份，避免两处对字段的理解慢慢走岔。
export function emailSubmissionOf(detail) {
  const value = detail && typeof detail === "object" ? detail.emailSubmission : null;
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

export function emailSenderOf(submission) {
  const from = submission?.from;
  if (typeof from === "string") return { name: "", address: from };
  if (!from || typeof from !== "object" || Array.isArray(from)) return { name: "", address: "" };
  return { name: String(from.name || ""), address: String(from.address || "") };
}
