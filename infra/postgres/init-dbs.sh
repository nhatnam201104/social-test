#!/bin/sh
set -eu

create_service_db() {
  db_name="$1"
  db_user="$2"
  db_pass="$3"

  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
    -v db_name="$db_name" -v db_user="$db_user" -v db_pass="$db_pass" <<'EOSQL'
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', :'db_user', :'db_pass')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'db_user')\gexec

SELECT format('CREATE DATABASE %I OWNER %I', :'db_name', :'db_user')
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'db_name')\gexec

SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', :'db_name')\gexec
SELECT format('GRANT ALL PRIVILEGES ON DATABASE %I TO %I', :'db_name', :'db_user')\gexec
EOSQL
}

create_service_db "${AUTH_DB_NAME:-auth_db}" "${AUTH_DB_USER:-auth_svc}" "${AUTH_DB_PASSWORD:-local_dev_auth_pass}"
create_service_db "${GRAPH_DB_NAME:-graph_db}" "${GRAPH_DB_USER:-graph_svc}" "${GRAPH_DB_PASSWORD:-local_dev_graph_pass}"
create_service_db "${POST_DB_NAME:-post_db}" "${POST_DB_USER:-post_svc}" "${POST_DB_PASSWORD:-local_dev_post_pass}"
create_service_db "${INTERACT_DB_NAME:-interact_db}" "${INTERACT_DB_USER:-interact_svc}" "${INTERACT_DB_PASSWORD:-local_dev_interact_pass}"
