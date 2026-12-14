"""Persistent minute rollups for the metric reports."""
import os
import sqlite3
import time
from contextlib import closing

DIMENSIONS = ("source", "destination", "server", "route", "protocol")
MEASURES = {
    "connections": "SUM(connections)", "download": "SUM(download)",
    "upload": "SUM(upload)", "total": "SUM(download + upload)",
    "proxy": "SUM(CASE WHEN route = 'Proxy' THEN download + upload ELSE 0 END)",
    "direct": "SUM(CASE WHEN route = 'Direct' THEN download + upload ELSE 0 END)",
}
INTERVALS = {"minute": 60, "hour": 3600, "day": 86400}
HISTORY_SECONDS = 366 * 86400
MAX_REPORT_SECONDS = 31 * 86400


class MetricHistory:
    def __init__(self, path):
        self.path = path
        self.last_cleanup = 0

    def connect(self):
        if not os.path.exists(self.path):
            fd = os.open(self.path, os.O_CREAT | os.O_WRONLY, 0o600)
            os.close(fd)
        return sqlite3.connect(self.path, timeout=8)

    def initialise(self):
        with closing(self.connect()) as db, db:
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("""
                CREATE TABLE IF NOT EXISTS metrics (
                    minute INTEGER NOT NULL, source TEXT NOT NULL, destination TEXT NOT NULL,
                    server TEXT NOT NULL, route TEXT NOT NULL, protocol TEXT NOT NULL,
                    connections INTEGER NOT NULL, download INTEGER NOT NULL, upload INTEGER NOT NULL,
                    PRIMARY KEY (minute, source, destination, server, route, protocol)
                ) WITHOUT ROWID
            """)

    def record(self, minute, data):
        with closing(self.connect()) as db, db:
            db.executemany("""
                INSERT INTO metrics VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT DO UPDATE SET connections=connections+excluded.connections,
                    download=download+excluded.download, upload=upload+excluded.upload
            """, [(minute, *key, *row) for key, row in data.items()])
            now = int(time.time())
            if now - self.last_cleanup >= 3600:
                db.execute("DELETE FROM metrics WHERE minute < ?", (now - HISTORY_SECONDS,))
                self.last_cleanup = now

    @staticmethod
    def dimension(item):
        if item in INTERVALS:
            return f"(minute / {INTERVALS[item]}) * {INTERVALS[item]}"
        return item

    @staticmethod
    def period_filter(start, end, source):
        where = " WHERE minute >= ? AND minute < ?"
        values = [start, end]
        if source:
            where += " AND source = ?"
            values.append(source)
        return where, values

    def report(self, start, end, dimensions, measures, sort, source=""):
        group = [self.dimension(item) for item in dimensions]
        fields = [*group, *(f"COALESCE({MEASURES[item]}, 0) AS {item}" for item in measures)]
        where, values = self.period_filter(start, end, source)
        grouping = " GROUP BY " + ", ".join(group) if group else ""
        ordering = ", ".join([f"{sort} DESC", *group])
        with closing(self.connect()) as db, db:
            sources = [row[0] for row in db.execute(
                "SELECT DISTINCT source FROM metrics WHERE minute >= ? AND minute < ? ORDER BY source",
                (start, end),
            )]
            summary = db.execute(
                "SELECT " + ", ".join(f"COALESCE({expr}, 0)" for expr in MEASURES.values()) + " FROM metrics" + where,
                values,
            ).fetchone()
            rows = db.execute("SELECT " + ", ".join(fields) + " FROM metrics" + where + grouping
                              + f" ORDER BY {ordering} LIMIT 501", values).fetchall()
        return dict(summary=dict(zip(MEASURES, summary)), rows=rows[:500], limited=len(rows) > 500, sources=sources)

    def details(self, start, end, source, dimensions, values, after):
        # The primary key also gives a stable, lossless traversal of the matching rows.
        keys = ", ".join(("minute", *DIMENSIONS))
        where, params = self.period_filter(start, end, source)
        for column, value in zip(dimensions, values):
            where += f" AND {self.dimension(column)} = ?"
            params.append(value)
        if after is not None:
            where += f" AND ({keys}) > (?, ?, ?, ?, ?, ?)"
            params.extend(after)
        fields = keys + """,
            connections, download, upload, download + upload,
            CASE WHEN route = 'Proxy' THEN download + upload ELSE 0 END,
            CASE WHEN route = 'Direct' THEN download + upload ELSE 0 END
        """
        with closing(self.connect()) as db, db:
            rows = db.execute("SELECT " + fields + " FROM metrics" + where
                              + f" ORDER BY {keys} LIMIT 101", params).fetchall()
        return {"rows": rows[:100], "next": rows[99][:6] if len(rows) > 100 else None}
