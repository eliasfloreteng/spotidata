-- How each audio file sounds, as a model hears it (sound.rs): the styles it
-- hears and an embedding where tracks that sound alike lie close together.
-- Keyed by the content, so a renamed file keeps its sound; heard again when
-- the model changes. Spotidata's sorter compares songs by it.

create table deckhand.sounds (
    hash        text primary key check (hash ~ '^[0-9a-f]{64}$'),
    model       text not null,
    embedding   real[] check (cardinality(embedding) = 1280),
    styles      jsonb check (jsonb_typeof(styles) = 'object'),
    error       text,
    heard_at    timestamptz not null default now(),
    check ((embedding is null) = (error is not null)),
    check ((embedding is null) = (styles is null))
);
comment on table deckhand.sounds is
    'How the audio file with this content (deckhand.files.hash) sounds, heard by the model: Essentia''s '
    'Discogs-EffNet (CC BY-NC-SA 4.0), from three half-minute excerpts.';
comment on column deckhand.sounds.model is 'The model that heard it; another model hears every file again.';
comment on column deckhand.sounds.embedding is
    'The model''s embedding, averaged over the excerpts: close for tracks that sound alike (compare by cosine, '
    'after centring on the mean of all). Null when the file could not be heard (error says why).';
comment on column deckhand.sounds.styles is
    'The ten Discogs styles it hears most ("Electronic---Deep House"), each with how sure the model is, 0–1.';

-- One sound per recording, from the file deckhand.recordings picks for it.
create view deckhand.recording_sounds as
    select r.isrc, s.model, s.embedding, s.styles
      from deckhand.recordings r
      join deckhand.files f on f.name = r.file
      join deckhand.sounds s on s.hash = f.hash
     where s.embedding is not null;
comment on view deckhand.recording_sounds is
    'How each recording in the music folder (by ISRC) sounds: the model''s embedding and styles for its file.';

do $$
begin
    if exists (select 1 from pg_roles where rolname = 'spotidata_mcp') then
        grant select on deckhand.sounds, deckhand.recording_sounds to spotidata_mcp;
    end if;
end $$;
