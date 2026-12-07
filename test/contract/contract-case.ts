/** One behaviour of a port, checked against the subject each adapter's test file gives it. */
export interface ContractCase<Subject> {
  name: string;
  check: (subject: Subject) => Promise<void>;
}
