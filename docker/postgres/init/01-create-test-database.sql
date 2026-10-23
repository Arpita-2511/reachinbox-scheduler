-- Separate database for automated tests so test runs never touch development data.
-- Executed once, when the Postgres data volume is first initialised.
CREATE DATABASE reachinbox_test;
