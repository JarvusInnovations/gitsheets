/** A record's title and which source gave it. */
export interface RecordTitle {
  readonly title: string;
  /**
   * `template`: the sheet's `title` template. `heading`: the level-one heading
   * a markdown body opens with. `key`: the record's key.
   */
  readonly source: 'template' | 'heading' | 'key';
}
