# /docker-entrypoint-initdb.d hook — the postgres entrypoint sources this after every
# fresh initdb. The compose stack keeps PGDATA on tmpfs, so each container start is a
# fresh init and the entrypoint regenerates postgresql.conf from scratch every time;
# this hook re-points it at the mounted ./postgresql.conf (file_copy_method = clone —
# PostgreSQL 18 reflink cloning). The include lands at the end of the file, so the
# snippet wins over the generated defaults; postgresql.auto.conf still overrides both.
printf "\ninclude = '/etc/pg-extra/postgresql.conf'\n" >> "$PGDATA/postgresql.conf"
