-- On-demand translation cache for public cards.
--
-- One row is both a cache entry and a job record. The source hash covers the
-- exact Markdown shown by the card plus its source language, so an edited
-- source naturally stops matching old translations.

CREATE TABLE public.translations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    intel_id uuid NOT NULL,
    target_lang text NOT NULL,
    source_lang text NOT NULL,
    source_hash text NOT NULL,
    body_md text,
    status text DEFAULT 'pending'::text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    error text,
    agent text DEFAULT ''::text NOT NULL,
    model text DEFAULT ''::text NOT NULL,
    prompt_version text DEFAULT ''::text NOT NULL,
    usage jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    started_at timestamp with time zone,
    CONSTRAINT translations_pkey PRIMARY KEY (id),
    CONSTRAINT translations_intel_id_fkey FOREIGN KEY (intel_id) REFERENCES public.intel(id) ON DELETE CASCADE,
    CONSTRAINT translations_status_check CHECK (status = ANY (ARRAY['pending'::text, 'running'::text, 'ready'::text, 'failed'::text])),
    CONSTRAINT translations_attempts_check CHECK (attempts >= 0),
    CONSTRAINT translations_source_hash_check CHECK (char_length(source_hash) >= 16),
    CONSTRAINT translations_intel_target_hash_key UNIQUE (intel_id, target_lang, source_hash)
);

CREATE INDEX translations_status_created_idx ON public.translations (status, created_at);
CREATE INDEX translations_intel_id_idx ON public.translations (intel_id);

ALTER TABLE public.schema_version DROP CONSTRAINT schema_version_v2;
UPDATE public.schema_version SET version = 3;
ALTER TABLE public.schema_version ADD CONSTRAINT schema_version_v3 CHECK (version = 3);
