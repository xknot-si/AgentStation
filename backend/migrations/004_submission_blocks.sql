-- 后台可即时管理的投稿拒收名单。环境变量名单仍作为部署级兜底，
-- 读取时两者合并；本表新增/移除无需重启 Backend。

CREATE TABLE public.submission_blocks (
    id bigserial PRIMARY KEY,
    pattern text NOT NULL,
    note text NOT NULL DEFAULT '',
    created_at timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT submission_blocks_pattern_check CHECK (char_length(pattern) >= 3 AND char_length(pattern) <= 320),
    CONSTRAINT submission_blocks_note_check CHECK (char_length(note) <= 200),
    CONSTRAINT submission_blocks_pattern_key UNIQUE (pattern)
);

CREATE INDEX submission_blocks_created_idx ON public.submission_blocks (created_at DESC);

ALTER TABLE public.schema_version DROP CONSTRAINT schema_version_v4;
UPDATE public.schema_version SET version = 5;
ALTER TABLE public.schema_version ADD CONSTRAINT schema_version_v5 CHECK (version = 5);
