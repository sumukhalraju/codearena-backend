ALTER TABLE match_players
  DROP CONSTRAINT match_players_total_score_check,
  ADD CONSTRAINT match_players_total_score_check CHECK (total_score >= 0);

ALTER TABLE round_scores
  DROP CONSTRAINT round_scores_score_check,
  ADD CONSTRAINT round_scores_score_check CHECK (score >= 0);

CREATE TABLE match_player_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  match_id uuid NOT NULL,
  round_index integer NOT NULL,
  user_id uuid NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal > 0),
  problem_id uuid NOT NULL REFERENCES problems (id),
  snapshot jsonb NOT NULL,
  presented_at timestamptz NOT NULL,
  completed_at timestamptz,
  solved_at timestamptz,
  score integer NOT NULL DEFAULT 0 CHECK (score >= 0),
  FOREIGN KEY (match_id) REFERENCES matches (id) ON DELETE CASCADE,
  FOREIGN KEY (match_id, round_index) REFERENCES match_rounds (match_id, round_index) ON DELETE CASCADE,
  FOREIGN KEY (match_id, user_id) REFERENCES match_players (match_id, user_id) ON DELETE CASCADE,
  UNIQUE (match_id, round_index, user_id, ordinal),
  UNIQUE (match_id, round_index, user_id, problem_id)
);

CREATE INDEX match_player_challenges_current_idx
  ON match_player_challenges (match_id, round_index, user_id, ordinal DESC);

ALTER TABLE submissions
  ADD COLUMN challenge_id uuid REFERENCES match_player_challenges (id) ON DELETE SET NULL;

INSERT INTO match_player_challenges (
  match_id,
  round_index,
  user_id,
  ordinal,
  problem_id,
  snapshot,
  presented_at,
  completed_at,
  solved_at,
  score
)
SELECT
  r.match_id,
  r.round_index,
  p.user_id,
  1,
  r.problem_id,
  r.snapshot,
  COALESCE(r.starts_at, now()),
  CASE WHEN s.correct OR (r.round_type IN ('predict', 'logic') AND submitted.received_at IS NOT NULL)
    THEN COALESCE(submitted.received_at, now()) ELSE NULL END,
  CASE WHEN s.correct THEN COALESCE(submitted.received_at, now()) ELSE NULL END,
  COALESCE(s.score, 0)
FROM match_rounds r
JOIN matches m ON m.id = r.match_id AND m.status = 'live'
JOIN match_players p ON p.match_id = m.id
LEFT JOIN round_scores s ON s.match_id = r.match_id AND s.round_index = r.round_index AND s.user_id = p.user_id
LEFT JOIN LATERAL (
  SELECT max(received_at) AS received_at
  FROM submissions sub
  WHERE sub.match_id = r.match_id AND sub.round_index = r.round_index AND sub.user_id = p.user_id AND sub.kind = 'graded'
) submitted ON true
WHERE r.status = 'active'
ON CONFLICT (match_id, round_index, user_id, ordinal) DO NOTHING;

UPDATE submissions sub
SET challenge_id = c.id
FROM match_player_challenges c
WHERE sub.challenge_id IS NULL
  AND c.match_id = sub.match_id
  AND c.round_index = sub.round_index
  AND c.user_id = sub.user_id
  AND c.ordinal = 1;
