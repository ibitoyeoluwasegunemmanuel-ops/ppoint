-- Landmarks used by routing enrichment and AI mapping.
CREATE TABLE IF NOT EXISTS landmarks (
    id SERIAL PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    type VARCHAR(100),
    latitude NUMERIC(10, 8) NOT NULL,
    longitude NUMERIC(11, 8) NOT NULL,
    city VARCHAR(120),
    state VARCHAR(120),
    country VARCHAR(120),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- PostGIS objects are created only when the extension is installed.
-- Production and PostGIS staging must have PostGIS enabled.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'postgis') THEN
        EXECUTE 'ALTER TABLE landmarks ADD COLUMN IF NOT EXISTS location geometry(POINT, 4326)';
        EXECUTE 'CREATE INDEX IF NOT EXISTS idx_landmarks_location ON landmarks USING GIST(location)';
        EXECUTE 'CREATE INDEX IF NOT EXISTS idx_landmarks_location_geography ON landmarks USING GIST ((location::geography))';

        -- Queries use ST_DWithin(location::geography, ...); a functional GiST index
        -- lets the planner use an index instead of a sequential scan.
        EXECUTE 'CREATE INDEX IF NOT EXISTS idx_addresses_location_geography ON addresses USING GIST ((location::geography))';
    END IF;
END $$;
