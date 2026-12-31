// 后端返回的一条记录 → InformationCard 的展示 props。
export function cardProps(item) {
  const meta = item?.kMeta || {};
  const author = item?.author || {};
  return {
    postId: item?.id || "",
    body: item?.body || "",
    category: meta.category || "",
    topics: meta.topics || [],
    language: meta.language || "",
    sourceLanguage: meta.sourceLanguage || "",
    sourceHash: meta.sourceHash || "",
    images: item?.images || [],
    audio: item?.audio || [],
    videos: item?.videos || [],
    attachments: item?.attachments || [],
    note: meta.note || "",
    verdict: meta.verdict || "",
    authorName: author.name || "",
    createdAt: meta.createdAt || "",
  };
}
