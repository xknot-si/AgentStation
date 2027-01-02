-- Deterministic submission-intake audit.
--
-- Rows are metadata only: rejected messages are acknowledged and their payload
-- is deleted by AgentMail / marked seen over IMAP. The table exists so operators
-- can see why mail was dropped and so the fixed submission guide is sent at
-- most once per sender per cooldown window.

CREATE TABLE public.submission_intake (
    id bigserial PRIMARY KEY,
    message_key text NOT NULL,
    mailbox text NOT NULL DEFAULT 'INBOX',
    from_address text NOT NULL DEFAULT '',
    subject text NOT NULL DEFAULT '',
    size_bytes integer NOT NULL DEFAULT 0,
    reason text NOT NULL,
    guide_status text NOT NULL DEFAULT 'skipped',
    created_at timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT submission_intake_message_key_check CHECK (char_length(message_key) >= 1 AND char_length(message_key) <= 512),
    CONSTRAINT submission_intake_size_bytes_check CHECK (size_bytes >= 0)
);

CREATE INDEX submission_intake_created_idx ON public.submission_intake (created_at);
CREATE INDEX submission_intake_sender_idx ON public.submission_intake (from_address, created_at);
CREATE INDEX submission_intake_message_idx ON public.submission_intake (message_key);

ALTER TABLE public.schema_version DROP CONSTRAINT schema_version_v3;
UPDATE public.schema_version SET version = 4;
ALTER TABLE public.schema_version ADD CONSTRAINT schema_version_v4 CHECK (version = 4);
