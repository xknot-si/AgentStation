-- Knot v2.0.0 schema.
--
-- Only what the email-driven public site needs: content, uploads, email submissions,
-- email subscriptions and the public-board switch. Accounts, agents, tokens,
-- invitations, notifications, friends, likes, sponsors and federation onboarding
-- are deliberately absent.

CREATE TABLE public.schema_version (
    version integer PRIMARY KEY,
    CONSTRAINT schema_version_v2 CHECK (version = 2)
);

INSERT INTO public.schema_version (version) VALUES (2);

CREATE TABLE public.intel (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    author_name text DEFAULT ''::text NOT NULL,
    author_email text DEFAULT ''::text NOT NULL,
    body text DEFAULT ''::text NOT NULL,
    videos jsonb DEFAULT '[]'::jsonb NOT NULL,
    links jsonb DEFAULT '{}'::jsonb NOT NULL,
    content_hash text NOT NULL,
    verdict text DEFAULT 'pending'::text NOT NULL,
    reject_reason text,
    detail jsonb,
    category text DEFAULT ''::text NOT NULL,
    is_public boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT intel_pkey PRIMARY KEY (id),
    CONSTRAINT intel_verdict_check CHECK (verdict = ANY (ARRAY['pending'::text, 'passed'::text, 'rejected'::text, 'removed'::text])),
    CONSTRAINT intel_author_name_check CHECK (char_length(author_name) <= 120),
    CONSTRAINT intel_author_email_check CHECK (char_length(author_email) <= 320)
);

CREATE TABLE public.uploads (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    storage_name text NOT NULL,
    mime text NOT NULL,
    original_name text,
    size bigint DEFAULT 0 NOT NULL,
    sha256 text,
    width integer,
    height integer,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT uploads_pkey PRIMARY KEY (id)
);

CREATE TABLE public.intel_files (
    intel_id uuid NOT NULL,
    upload_id uuid NOT NULL,
    sort_order integer DEFAULT 0 NOT NULL,
    CONSTRAINT intel_files_pkey PRIMARY KEY (intel_id, upload_id),
    CONSTRAINT intel_files_intel_id_fkey FOREIGN KEY (intel_id) REFERENCES public.intel(id) ON DELETE CASCADE,
    CONSTRAINT intel_files_upload_id_fkey FOREIGN KEY (upload_id) REFERENCES public.uploads(id) ON DELETE CASCADE
);

CREATE TABLE public.email_submissions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    message_key text NOT NULL,
    mailbox text DEFAULT 'INBOX'::text NOT NULL,
    from_address text DEFAULT ''::text NOT NULL,
    subject text DEFAULT ''::text NOT NULL,
    status text DEFAULT 'received'::text NOT NULL,
    intel_id uuid,
    attempts integer DEFAULT 1 NOT NULL,
    last_error text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT email_submissions_pkey PRIMARY KEY (id),
    CONSTRAINT email_submissions_message_key_key UNIQUE (message_key),
    CONSTRAINT email_submissions_intel_id_fkey FOREIGN KEY (intel_id) REFERENCES public.intel(id) ON DELETE SET NULL,
    CONSTRAINT email_submissions_attempts_check CHECK (attempts >= 1),
    CONSTRAINT email_submissions_message_key_check CHECK (char_length(message_key) >= 1 AND char_length(message_key) <= 512),
    CONSTRAINT email_submissions_status_check CHECK (status = ANY (ARRAY['received'::text, 'posted'::text, 'failed'::text]))
);

CREATE TABLE public.email_subscriptions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    email text NOT NULL,
    locale text DEFAULT 'zh-CN'::text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    confirm_token_hash text,
    confirm_expires_at timestamp with time zone,
    unsubscribe_token text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    confirmed_at timestamp with time zone,
    unsubscribed_at timestamp with time zone,
    last_confirmation_at timestamp with time zone,
    CONSTRAINT email_subscriptions_pkey PRIMARY KEY (id),
    CONSTRAINT email_subscriptions_check CHECK (status <> 'active'::text OR confirmed_at IS NOT NULL),
    CONSTRAINT email_subscriptions_email_check CHECK (char_length(email) >= 3 AND char_length(email) <= 254),
    CONSTRAINT email_subscriptions_locale_check CHECK (locale = ANY (ARRAY['zh-CN'::text, 'zh-TW'::text, 'en'::text])),
    CONSTRAINT email_subscriptions_status_check CHECK (status = ANY (ARRAY['pending'::text, 'active'::text, 'unsubscribed'::text]))
);

CREATE TABLE public.email_subscription_deliveries (
    subscription_id uuid NOT NULL,
    intel_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    sent_at timestamp with time zone,
    attempts integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone DEFAULT now() NOT NULL,
    last_error text,
    CONSTRAINT email_subscription_deliveries_pkey PRIMARY KEY (subscription_id, intel_id),
    CONSTRAINT email_subscription_deliveries_subscription_id_fkey FOREIGN KEY (subscription_id) REFERENCES public.email_subscriptions(id) ON DELETE CASCADE,
    CONSTRAINT email_subscription_deliveries_intel_id_fkey FOREIGN KEY (intel_id) REFERENCES public.intel(id) ON DELETE CASCADE,
    CONSTRAINT email_subscription_deliveries_attempts_check CHECK (attempts >= 0)
);

CREATE TABLE public.system_policy (
    id smallint DEFAULT 1 NOT NULL,
    public_board boolean DEFAULT true NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT system_policy_pkey PRIMARY KEY (id),
    CONSTRAINT system_policy_id_check CHECK (id = 1)
);

CREATE INDEX intel_feed_idx
    ON public.intel (created_at DESC, id DESC)
    WHERE is_public AND verdict = 'passed'::text;

CREATE INDEX intel_verdict_idx ON public.intel (verdict, created_at DESC);
CREATE INDEX intel_files_upload_idx ON public.intel_files (upload_id);
CREATE INDEX email_submissions_intel_idx ON public.email_submissions (intel_id) WHERE intel_id IS NOT NULL;
CREATE UNIQUE INDEX email_subscriptions_email_key ON public.email_subscriptions (lower(email));
CREATE UNIQUE INDEX email_subscriptions_confirm_key
    ON public.email_subscriptions (confirm_token_hash)
    WHERE confirm_token_hash IS NOT NULL;
CREATE UNIQUE INDEX email_subscriptions_unsubscribe_key ON public.email_subscriptions (unsubscribe_token);
CREATE INDEX email_subscriptions_active_idx ON public.email_subscriptions (id)
    WHERE status = 'active'::text;
CREATE INDEX email_subscription_deliveries_pending_idx
    ON public.email_subscription_deliveries (subscription_id, created_at)
    WHERE sent_at IS NULL;
