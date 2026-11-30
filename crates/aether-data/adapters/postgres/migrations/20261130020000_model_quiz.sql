ALTER TABLE channel_probe_targets ADD COLUMN quiz_config jsonb;

CREATE FUNCTION clear_disabled_quiz() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NOT NEW.enabled THEN NEW.quiz_config := NULL; END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER disable_model_quiz BEFORE UPDATE OF enabled ON channel_probe_targets
FOR EACH ROW EXECUTE FUNCTION clear_disabled_quiz();
