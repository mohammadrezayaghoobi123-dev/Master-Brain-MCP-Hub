import Database from 'better-sqlite3';

export interface PendingRecord {
  tenant: string;
  transitionId: string;
  previousSequence: number;
  previousDigest: string;
  nextSequence: number;
  nextDigest: string;
  proof: string;
  status: 'PENDING';
}

type PendingRow = {
  tenant: string;
  transition_id: string;
  previous_sequence: number;
  previous_digest: string;
  next_sequence: number;
  next_digest: string;
  proof: string;
  status: 'PENDING';
};

export class SQLitePendingJournalError extends Error {
  constructor(public readonly code: 'TRANSITION_ID_CONFLICT' | 'INVALID_PENDING_RECORD') {
    super(code === 'TRANSITION_ID_CONFLICT'
      ? 'Transition ID was reused with a different PENDING payload'
      : 'PENDING transition record has an invalid shape or value');
    this.name = 'SQLitePendingJournalError';
  }
}

export class SQLitePendingJournal {
  private readonly database: InstanceType<typeof Database>;
  private closed = false;

  constructor(databasePath: string) {
    this.database = new Database(databasePath);
    this.database.pragma('journal_mode = WAL');
    this.database.pragma('synchronous = FULL');
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS pending_transitions (
        transition_id TEXT PRIMARY KEY NOT NULL,
        tenant TEXT NOT NULL,
        previous_sequence INTEGER NOT NULL CHECK (previous_sequence >= 0),
        previous_digest TEXT NOT NULL,
        next_sequence INTEGER NOT NULL,
        next_digest TEXT NOT NULL,
        proof TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status = 'PENDING'),
        CHECK (next_sequence = previous_sequence + 1)
      ) STRICT;
    `);
  }

  stage(record: Omit<PendingRecord, 'status'>): void {
    this.assertOpen();
    if (
      typeof record !== 'object' || record === null || Array.isArray(record) ||
      typeof record.tenant !== 'string' || !record.tenant ||
      typeof record.transitionId !== 'string' || !record.transitionId ||
      typeof record.previousDigest !== 'string' || !record.previousDigest ||
      typeof record.nextDigest !== 'string' || !record.nextDigest ||
      typeof record.proof !== 'string' || !record.proof ||
      !Number.isSafeInteger(record.previousSequence) ||
      !Number.isSafeInteger(record.nextSequence) ||
      record.previousSequence < 0 ||
      record.nextSequence !== record.previousSequence + 1
    ) {
      throw new SQLitePendingJournalError('INVALID_PENDING_RECORD');
    }

    const findExisting = this.database.prepare(
      'SELECT * FROM pending_transitions WHERE transition_id = ?',
    );
    const insert = this.database.prepare(`
      INSERT INTO pending_transitions (
        transition_id, tenant, previous_sequence, previous_digest,
        next_sequence, next_digest, proof, status
      ) VALUES (
        @transitionId, @tenant, @previousSequence, @previousDigest,
        @nextSequence, @nextDigest, @proof, 'PENDING'
      )
    `);

    this.database.transaction((value: Omit<PendingRecord, 'status'>) => {
      const existing = findExisting.get(value.transitionId) as PendingRow | undefined;
      if (existing) {
        const identical =
          existing.tenant === value.tenant &&
          existing.previous_sequence === value.previousSequence &&
          existing.previous_digest === value.previousDigest &&
          existing.next_sequence === value.nextSequence &&
          existing.next_digest === value.nextDigest &&
          existing.proof === value.proof &&
          existing.status === 'PENDING';
        if (identical) return;
        throw new SQLitePendingJournalError('TRANSITION_ID_CONFLICT');
      }
      insert.run(value);
    })(record);
  }

  get(transitionId: string): PendingRecord | undefined {
    this.assertOpen();
    const row = this.database.prepare(
      'SELECT * FROM pending_transitions WHERE transition_id = ?',
    ).get(transitionId) as PendingRow | undefined;
    return row ? this.toRecord(row) : undefined;
  }

  listPending(): PendingRecord[] {
    this.assertOpen();
    const rows = this.database.prepare(
      'SELECT * FROM pending_transitions WHERE status = ? ORDER BY rowid',
    ).all('PENDING') as PendingRow[];
    return rows.map((row) => this.toRecord(row));
  }

  close(): void {
    if (!this.closed) {
      this.database.close();
      this.closed = true;
    }
  }

  private toRecord(row: PendingRow): PendingRecord {
    return {
      tenant: row.tenant,
      transitionId: row.transition_id,
      previousSequence: row.previous_sequence,
      previousDigest: row.previous_digest,
      nextSequence: row.next_sequence,
      nextDigest: row.next_digest,
      proof: row.proof,
      status: row.status,
    };
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('PENDING journal is closed');
  }
}
