import { Mailmap } from './mailmap';

describe('Mailmap', () => {
  it('reads the four entry forms of gitmailmap(5)', () => {
    const mailmap = Mailmap.parse(
      [
        'Proper Name <only-name@x.io>',
        '<proper@x.io> <only-email@x.io>',
        'Proper Name <proper@x.io> <both@x.io>',
        'Proper Name <proper@x.io> Commit Name <matching-name@x.io>',
      ].join('\n'),
    );

    expect(mailmap.lookup('any', 'only-name@x.io')?.name).toBe('Proper Name');
    expect(mailmap.lookup('any', 'only-email@x.io')).toMatchObject({ email: 'proper@x.io' });
    expect(mailmap.lookup('any', 'only-email@x.io')?.name).toBeUndefined();
    expect(mailmap.lookup('any', 'both@x.io')).toMatchObject({
      name: 'Proper Name',
      email: 'proper@x.io',
    });
    expect(mailmap.lookup('Commit Name', 'matching-name@x.io')?.name).toBe('Proper Name');
    // The last form applies to that commit name only.
    expect(mailmap.lookup('Somebody Else', 'matching-name@x.io')?.name).toBeUndefined();
  });

  it('matches names and addresses regardless of case', () => {
    const mailmap = Mailmap.parse('Ada <ada@x.io> ADA L <Shared@X.io>');
    expect(mailmap.lookup('ada l', 'shared@x.IO')?.name).toBe('Ada');
  });

  it('prefers the entry for a commit name over the one for the whole address', () => {
    const mailmap = Mailmap.parse(
      ['Ada <ada@x.io> Ada <shared@x.io>', 'The Team <shared@x.io>'].join('\n'),
    );
    expect(mailmap.lookup('Ada', 'shared@x.io')?.email).toBe('ada@x.io');
    expect(mailmap.lookup('Bo', 'shared@x.io')?.name).toBe('The Team');
  });

  it('skips comments, blank and malformed lines, and lets a later line win', () => {
    const mailmap = Mailmap.parse(
      [
        '# Ada <commented@x.io>',
        '',
        'no address here',
        'First <dup@x.io>',
        'Second <dup@x.io>   # trailing comment',
      ].join('\r\n'),
    );
    expect(mailmap.lookup('x', 'commented@x.io')).toBeNull();
    expect(mailmap.lookup('x', 'dup@x.io')?.name).toBe('Second');
  });

  it('knows nothing about an address without an entry', () => {
    expect(Mailmap.parse('').lookup('Ada', 'ada@x.io')).toBeNull();
  });
});
