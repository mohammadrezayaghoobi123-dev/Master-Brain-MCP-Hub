import Database from 'better-sqlite3';

export interface JournalTerminalizationAcknowledgement {
  transitionId: string;
  status: 'COMMITTED';
  witnessReceipt: string;
}

export interface PendingRecord {
  tenant: string;
  transitionId: string;
  previousSequence: number;
  previousDigest: string;
  nextSequence: number;
  nextDigest: string;
  proof: string;
  status: 'PENDING' | 'COMMITTED';
  witnessReceipt?: string;
}

type PendingRow = {
  tenant: string;
  transition_id: string;
  previous_sequence: number;
  previous_digest: string;
  next_sequence: number;
  next_digest: string;
  proof: string;
  status: 'PENDING' | 'COMMITTED';
  witness_receipt: string | null;
};

export class SQLitePendingJournalError extends Error {
  constructor(public readonly code: 'TRANSITION_ID_CONFLICT' | 'INVALID_PENDING_RECORD' | 'WITNESS_RECEIPT_MISMATCH' | 'PENDING_RECORD_NOT_FOUND') {
    super(code === 'TRANSITION_ID_CONFLICT'
      ? 'Transition ID was reused with a different payload'
      : code === 'WITNESS_RECEIPT_MISMATCH'
        ? 'Witness receipt does not match the durable PENDING proof'
        : code === 'PENDING_RECORD_NOT_FOUND'
          ? 'PENDING transition record does not exist'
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
        status TEXT NOT NULL CHECK (status IN ('PENDING', 'COMMITTED')),
        witness_receipt TEXT,
        CHECK (next_sequence = previous_sequence + 1),
        CHECK ((status = 'PENDING' AND witness_receipt IS NULL) OR
               (status = 'COMMITTED' AND witness_receipt IS NOT NULL))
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
        next_sequence, next_digest, proof, status, witness_receipt
      ) VALUES (
        @transitionId, @tenant, @previousSequence, @previousDigest,
        @nextSequence, @nextDigest, @proof, 'PENDING', NULL
      )
    `);

    const stageTransaction = this.database.transaction((value: Omit<PendingRecord, 'status'>) => {
      const existing = findExisting.get(value.transitionId) as PendingRow | undefined;
      if (existing) {
        const identical =
          existing.tenant === value.tenant &&
          existing.previous_sequence === value.previousSequence &&
          existing.previous_digest === value.previousDigest &&
          existing.next_sequence === value.nextSequence &&
          existing.next_digest === value.nextDigest &&
          existing.proof === value.proof &&
          (existing.status === 'PENDING' || existing.status === 'COMMITTED');
        if (identical) {
          if (existing.status === 'COMMITTED') {
            this.assertCommittedRowIntegrity(existing);
          }
          return;
        }
        throw new SQLitePendingJournalError('TRANSITION_ID_CONFLICT');
      }
      insert.run(value);
    });
    stageTransaction.immediate(record);
  }

  get(transitionId: string): PendingRecord | undefined {
    this.assertOpen();
    const row = this.database.prepare(
      'SELECT * FROM pending_transitions WHERE transition_id = ?',
    ).get(transitionId) as PendingRow | undefined;
    return row ? this.toRecord(row) : undefined;
  }

  /**
   * Atomically records a verified Witness receipt and terminalizes one PENDING row.
   * The caller must first verify the receipt against the independently read current
   * Witness checkpoint. This test-only journal also checks exact proof/receipt binding.
   */
  recordWitnessCommit(
    transitionId: string,
    receipt: {
      transitionId: string;
      status: 'committed';
      payload: string;
      checkpoint: { sequence: number; digest: string };
    },
  ): JournalTerminalizationAcknowledgement {
    this.assertOpen();
    if (
      typeof transitionId !== 'string' || !transitionId ||
      typeof receipt !== 'object' || receipt === null || Array.isArray(receipt) ||
      receipt.transitionId !== transitionId ||
      receipt.status !== 'committed' ||
      typeof receipt.payload !== 'string' || !receipt.payload ||
      typeof receipt.checkpoint !== 'object' || receipt.checkpoint === null ||
      !Number.isSafeInteger(receipt.checkpoint.sequence) ||
      receipt.checkpoint.sequence < 1 ||
      typeof receipt.checkpoint.digest !== 'string' || !receipt.checkpoint.digest
    ) {
      throw new SQLitePendingJournalError('WITNESS_RECEIPT_MISMATCH');
    }

    const find = this.database.prepare(
      'SELECT * FROM pending_transitions WHERE transition_id = ?',
    );
    const update = this.database.prepare(`
      UPDATE pending_transitions
      SET status = 'COMMITTED', witness_receipt = @witnessReceipt
      WHERE transition_id = @transitionId AND status = 'PENDING'
    `);
    const serializedReceipt = JSON.stringify(receipt);

    const commitTransaction = this.database.transaction(() => {
      const row = find.get(transitionId) as PendingRow | undefined;
      if (!row) throw new SQLitePendingJournalError('PENDING_RECORD_NOT_FOUND');

      let proof: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(row.proof);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          throw new Error('Pending proof must be a JSON object');
        }
        proof = parsed as Record<string, unknown>;
      } catch {
        throw new SQLitePendingJournalError('WITNESS_RECEIPT_MISMATCH');
      }
      const expectedPayload = JSON.stringify([
        'sqlite-witness-reference-model-v1',
        proof.tenant,
        proof.transitionId,
        proof.previousSequence,
        proof.previousDigest,
        proof.nextSequence,
        proof.nextDigest,
      ]);
      if (
        proof.transitionId !== row.transition_id ||
        proof.tenant !== row.tenant ||
        proof.previousSequence !== row.previous_sequence ||
        proof.previousDigest !== row.previous_digest ||
        proof.nextSequence !== row.next_sequence ||
        proof.nextDigest !== row.next_digest ||
        receipt.payload !== expectedPayload ||
        receipt.checkpoint.sequence !== row.next_sequence ||
        receipt.checkpoint.digest !== row.next_digest
      ) {
        throw new SQLitePendingJournalError('WITNESS_RECEIPT_MISMATCH');
      }

      if (row.status === 'COMMITTED') {
        if (row.witness_receipt !== serializedReceipt) {
          throw new SQLitePendingJournalError('TRANSITION_ID_CONFLICT');
        }
        return;
      }
      const result = update.run({ transitionId, witnessReceipt: serializedReceipt });
      if (result.changes !== 1) {
        throw new SQLitePendingJournalError('WITNESS_RECEIPT_MISMATCH');
      }
    });
    commitTransaction.immediate();
    return { transitionId, status: 'COMMITTED', witnessReceipt: serializedReceipt };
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

  private assertCommittedRowIntegrity(row: PendingRow): void {
    if (row.status !== 'COMMITTED' || typeof row.witness_receipt !== 'string') {
      throw new SQLitePendingJournalError('WITNESS_RECEIPT_MISMATCH');
    }

    let proof: Record<string, unknown>;
    let receipt: Record<string, unknown>;
    try {
      const parsedProof: unknown = JSON.parse(row.proof);
      const parsedReceipt: unknown = JSON.parse(row.witness_receipt);
      if (
        typeof parsedProof !== 'object' || parsedProof === null || Array.isArray(parsedProof) ||
        typeof parsedReceipt !== 'object' || parsedReceipt === null || Array.isArray(parsedReceipt)
      ) {
        throw new Error('Committed proof and receipt must be JSON objects');
      }
      proof = parsedProof as Record<string, unknown>;
      receipt = parsedReceipt as Record<string, unknown>;
    } catch {
      throw new SQLitePendingJournalError('WITNESS_RECEIPT_MISMATCH');
    }

    const checkpoint = receipt.checkpoint;
    const expectedPayload = JSON.stringify([
      'sqlite-witness-reference-model-v1',
      proof.tenant,
      proof.transitionId,
      proof.previousSequence,
      proof.previousDigest,
      proof.nextSequence,
      proof.nextDigest,
    ]);
    if (
      proof.transitionId !== row.transition_id ||
      proof.tenant !== row.tenant ||
      proof.previousSequence !== row.previous_sequence ||
      proof.previousDigest !== row.previous_digest ||
      proof.nextSequence !== row.next_sequence ||
      proof.nextDigest !== row.next_digest ||
      receipt.transitionId !== row.transition_id ||
      receipt.status !== 'committed' ||
      receipt.payload !== expectedPayload ||
      typeof checkpoint !== 'object' || checkpoint === null || Array.isArray(checkpoint) ||
      (checkpoint as Record<string, unknown>).sequence !== row.next_sequence ||
      (checkpoint as Record<string, unknown>).digest !== row.next_digest ||
      JSON.stringify(receipt) !== row.witness_receipt
    ) {
      throw new SQLitePendingJournalError('WITNESS_RECEIPT_MISMATCH');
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
      ...(row.witness_receipt !== null ? { witnessReceipt: row.witness_receipt } : {}),
    };
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('PENDING journal is closed');
  }
}
