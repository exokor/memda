#!/usr/bin/perl
# signal witness for test-gate phases. Instrumentation only -- it never changes
# a phase's verdict.
#
#   perl bin/signal-witness.pl --record <file.jsonl> -- <command> [args...]
#
# Runs <command> as a child in the SAME process group (no setpgrp, so group
# semantics are unchanged) with stdin/stdout/stderr passed through untouched.
# TERM/INT/HUP aimed at the witness itself are caught via SA_SIGINFO, which
# names the sender pid/uid unprivileged; each one is forwarded to the child,
# then recorded as one JSON line plus a `ps -axo` snapshot. A signal aimed only
# at the child (or a deeper descendant) produces no "signal" line -- that
# absence is itself the attribution. An "exit" line is always appended, and
# the witness exits with the child's status (its exit code, or 128 + the
# signal number that terminated it).
#
# A process with live children cannot trust its own siginfo slot.
# On xnu the slot is per process, and proc_exit overwrites it with the exiting
# child between a group signal's post and its delivery -- so a group TERM that
# also kills the command names the command instead of the killer.
# The witness therefore forks a CHILDLESS sentinel after the command: the
# newest group member (posted first), with nothing that can exit under it, so
# its slot only ever holds a sender. A signal it carries is recorded with
# "scope":"group"; one only the witness caught is "direct", and a direct catch
# whose siginfo carries a CLD code is "siginfoOverwritten":true (no sender).
# The exit line carries the sentinel's pid, already reaped.
#
# "After the command" means after the command's EXEC, not merely after its fork.
# xnu re-inserts a process at the HEAD of its process group's member list on
# every exec: kern_exec.c:4189/:5433 call cloneproc(old_task, NULL, p,
# CLONEPROC_EXEC), kern_fork.c:1004 then runs pgrp_enter_locked(parent, child),
# kern_proc.c:2930 -> pgrp_add_member -> kern_proc.c:2608
# LIST_INSERT_HEAD(&pgrp->pg_members, p, p_pglist). A group send walks that list
# newest-first, so forking the sentinel while the command is still pre-exec lets
# the command's later exec re-insert it ABOVE the sentinel: the command is then
# posted first, dies first, and the waitpid-return query reaches a sentinel the
# killer has not posted yet -- no signal line at all (the NONE mode). A
# close-on-exec pipe (the barrier at the command fork) holds the sentinel fork
# until the command has exec'd, which is what makes the sentinel the newest
# member for the command's first image. LIMITATION, deliberate: a command that
# execs AGAIN later (`bash -c '...; exec sleep'`) re-enters at the head after
# the sentinel, so the order is guaranteed for the command's first image only --
# kern_fork.c:1004 is exec-wide.
#
# A group send posts to the sentinel (newest first) before the witness, but
# delivery is asynchronous in both directions: the witness can run its own copy
# while the sentinel's is still pending, and a send that lands before the
# sentinel fork is in the group all the same. So an own copy is matched against
# the sentinel entries reported for its signal number -- an entry reported
# first is consumed by the copy that follows it, a copy caught before the
# sentinel fork waits for the post-waitpid query ("ordered": an answer
# cannot precede the sentinel's handler) -- or one send gets recorded twice,
# once from each process.
#
# POSIX only; no CPAN modules (/usr/bin/perl 5.34.1 on macOS).
use strict;
use warnings;
use Config;
use Fcntl qw(F_SETFD FD_CLOEXEC);
use POSIX qw(SIGTERM SIGINT SIGHUP SA_SIGINFO EINTR SIG_BLOCK SIG_UNBLOCK SIG_SETMASK floor);

my $record;
my @command;
while (@ARGV) {
  my $arg = shift @ARGV;
  if ($arg eq '--record') {
    $record = shift @ARGV;
  } elsif ($arg eq '--') {
    @command = @ARGV;
    last;
  } else {
    print STDERR "signal-witness: unknown argument: $arg\n";
    exit 2;
  }
}
if (!defined $record || $record eq '' || !@command) {
  print STDERR "usage: signal-witness.pl --record <file.jsonl> -- <command> [args...]\n";
  exit 2;
}

my %SIG_NAMES = (SIGTERM() => 'TERM', SIGINT() => 'INT', SIGHUP() => 'HUP');
my $child_pid = 0;
my $child_reaped = 0;  # never forward to a reaped (possibly recycled) pid
my @pending;       # siginfo of signals caught before the child existed
my $busy = 0;      # a signal is being recorded; queue nested ones
my @queue;
my $ps_index = 0;
my $sentinel_pid = 0;   # childless sentinel in the group; 0 when there is none
my $sentinel_done = 0;  # start_sentinel has returned: no sentinel is coming
my $q_w;                # witness -> sentinel query pipe (write end)
my $a_r;                # sentinel -> witness answer pipe (read end)
my @seen;               # sentinel side only: "signo pid uid code" per catch
my @held;               # own copies no sentinel answer accounts for yet
my %answered;           # sentinel entries no own copy has claimed yet, per signo
my $hold_set;           # TERM/INT/HUP: held everywhere but the blocking waits
my $orig_mask;          # the phase's own mask, handed back to the command child

# A Perl-level handler is dispatched at an OPCODE BOUNDARY of
# whatever the witness happened to be running -- not at the machine instruction
# the kernel interrupted -- so "it is a signal handler" is not what protects it
# from the frame it interrupts. `sample` of a witness that hung outright showed
# exactly that re-entrancy: the handler re-entered the libc time lock the
# interrupted frame held, and blocked in the second entry forever.
#
#   main -> runops -> pp_entersub -> Perl_my_strftime -> Perl_init_tm
#     -> perly_sighandler -> call_sv -> runops -> pp_entersub
#       -> Perl_my_strftime -> Perl_init_tm -> _pthread_mutex_firstfit_lock_wait
#
# Dropping the libc time calls from iso_now (see below) removed the lock it was
# caught in, not the class: record_signal -> append_record/ps_line/
# write_ps_snapshot touch PerlIO, malloc and subprocess state that are not
# re-entrant with themselves either, and the witness now does that work on the
# main path after waitpid returns, where a signal can interrupt it.
#
# So the witness keeps TERM/INT/HUP BLOCKED while it runs record work, and frees
# them around each blocking wait (hold_signals/free_signals). On xnu an unblocked
# pending signal is delivered inside the sigprocmask call that frees it, so the
# handler runs at the boundary of the waitpid/read statement it was freed for,
# and never inside a record write.
#
# The exit path is the exception: from the command's death to exit the set is
# FREE (see the comment there). A signal posted while the set is held is not
# deferred, it is LOST -- the kernel leaves it pending and process exit drops it
# (probed: POSIX::sigpending reports it, and the witness exits with it still
# pending). A replica of that sequence: when the set stayed held across the
# waitpid return, runs recorded no signal line at all; the same replica
# with the set unblocked before that point recorded every run.
#
# TRADE-OFF, deliberate: on xnu a signal posted to a process that has it BLOCKED
# takes kern_sig.c's KERN_SIG_HOLD path, which returns before writing the
# per-process siginfo slot, so what the slot holds at delivery is whatever was
# there before -- not this poster. A DIRECT signal arriving inside a held window
# is therefore recorded with senderPid null and no sender line (write_signal_line
# already prints that shape for the same reason when the slot carries a CLD
# code), rather than with a pid we would have to guess. Linux writes the slot on
# both paths, so there the sender stays exact. Group sends are unaffected either
# way: they are attributed from the sentinel's own slot, which is never held.
sub hold_signals {
  POSIX::sigprocmask(SIG_BLOCK, $hold_set) if $hold_set;
}

sub free_signals {
  POSIX::sigprocmask(SIG_UNBLOCK, $hold_set) if $hold_set;
}

sub json_string {
  my ($value) = @_;
  return 'null' unless defined $value;
  my $out = $value;
  $out =~ s/\\/\\\\/g;
  $out =~ s/"/\\"/g;
  $out =~ s/([\x00-\x1f\x7f])/sprintf('\\u%04x', ord($1))/ge;
  return "\"$out\"";
}

sub json_number {
  my ($value) = @_;
  return (defined $value && $value =~ /^-?\d+$/) ? $value : 'null';
}

# The same UTC stamp gmtime+strftime produce for every epoch this can see,
# computed with integer arithmetic instead. gmtime/strftime take a libc lock
# (Perl_init_tm -> _pthread_mutex_firstfit_lock) that is NOT re-entrant, and
# iso_now runs on the signal path (write_signal_line is called from on_signal):
# a signal delivered while the interrupted frame was inside that lock hung the
# witness outright -- `sample` of a hung run, one thread:
#
#   main -> runops -> pp_entersub -> Perl_my_strftime -> Perl_init_tm
#     -> perly_sighandler -> call_sv -> runops -> pp_entersub
#       -> Perl_my_strftime -> Perl_init_tm -> _pthread_mutex_firstfit_lock_wait
#
# A signal handler may only use async-signal-safe calls; time(2) and floor(3)
# are, gmtime/strftime are not. No other call in this file takes that lock.
sub iso_now {
  my $t = time;
  my $days = floor($t / 86400);
  my $secs = $t - $days * 86400;             # 0..86399, UTC
  my $z = $days + 719468;                    # days from 0000-03-01 to the epoch
  my $era = floor($z / 146097);
  my $doe = $z - $era * 146097;              # day of era, [0, 146096]
  my $yoe = floor(($doe - floor($doe / 1460) + floor($doe / 36524) - floor($doe / 146096)) / 365);
  my $doy = $doe - (365 * $yoe + floor($yoe / 4) - floor($yoe / 100));
  my $mp = floor((5 * $doy + 2) / 153);
  my $d = $doy - floor((153 * $mp + 2) / 5) + 1;
  my $m = $mp + ($mp < 10 ? 3 : -9);
  my $y = $yoe + $era * 400 + ($m <= 2 ? 1 : 0);
  return sprintf('%04d-%02d-%02dT%02d:%02d:%02dZ',
    $y, $m, $d, int($secs / 3600), int(($secs % 3600) / 60), $secs % 60);
}

sub append_record {
  my ($line) = @_;
  # A record write failure must never change the phase's result.
  if (open(my $fh, '>>', $record)) {
    print {$fh} "$line\n";
    close($fh);
  } else {
    print STDERR "signal-witness: cannot append $record: $!\n";
  }
}

# One `ps -o pid=,ppid=,pgid=,uid=,etime=,command= -p PID` line, or undef when
# the process is gone. List-form open: no shell.
sub ps_line {
  my ($pid) = @_;
  return undef unless defined $pid && $pid =~ /^\d+$/ && $pid > 0;
  my $fh;
  open($fh, '-|', 'ps', '-o', 'pid=,ppid=,pgid=,uid=,etime=,command=', '-p', $pid) or return undef;
  local $/;
  my $text = <$fh>;
  close($fh);
  return undef unless defined $text;
  $text =~ s/^\s+//;
  $text =~ s/\s+$//;
  return $text eq '' ? undef : $text;
}

sub ancestry_of {
  my ($line) = @_;
  my @chain;
  my %seen;
  while (defined $line && @chain < 64) {
    my (undef, $ppid) = split(/\s+/, $line);
    last unless defined $ppid && $ppid =~ /^\d+$/ && $ppid > 0 && !$seen{$ppid}++;
    $line = ps_line($ppid);
    last unless defined $line;
    push @chain, $line;
    last if $ppid == 1;
  }
  return @chain;
}

sub write_ps_snapshot {
  my $path;
  do { $ps_index++; $path = "$record.ps-$ps_index.txt"; } while (-e $path);
  my $fh;
  if (open($fh, '-|', 'ps', '-axo', 'pid,ppid,pgid,etime,command')) {
    local $/;
    my $text = <$fh>;
    close($fh);
    if (open(my $out, '>', $path)) {
      print {$out} (defined $text ? $text : '');
      close($out);
    }
  }
}

# One "signal" line. $src is the siginfo the line is read from: the sentinel's
# copy for a group signal, the witness's own for a direct one. $mine marks the
# witness's own copy, whose slot a child's exit can overwrite on xnu.
sub write_signal_line {
  my ($src, $scope, $mine) = @_;
  my ($pid, $uid, $overwritten) = ($src->{pid}, $src->{uid}, 0);
  if ($mine && defined $src->{code} && $src->{code} >= 1 && $src->{code} <= 6) {
    # CLD_EXITED..CLD_CONTINUED: proc_exit wrote the exiting child into the
    # parent's single slot (bsd/kern/kern_exit.c), so the pid is not a sender
    # (a kill() gives code 0 on xnu and SI_USER, 0, on Linux).
    ($pid, $uid, $overwritten) = (undef, undef, 1);
  }
  my $sender = defined $pid ? ps_line($pid) : undef;
  my @ancestry = defined $sender ? ancestry_of($sender) : ();
  my $line = '{"event":"signal","at":' . json_string(iso_now())
    . ',"signal":' . json_string($SIG_NAMES{$src->{signo}} // $src->{signo})
    . ',"scope":' . json_string($scope)
    . ',"senderPid":' . json_number($pid)
    . ',"senderUid":' . json_number($uid)
    . ',"siCode":' . json_number($src->{code})
    . ',"witnessPid":' . json_number($$)
    . ',"childPid":' . json_number($child_pid)
    . ($overwritten ? ',"siginfoOverwritten":true' : '')
    . ',"sender":' . json_string($sender)
    . ',"senderAncestry":[' . join(',', map { json_string($_) } @ancestry) . ']}';
  append_record($line);
  write_ps_snapshot();
}

# The sentinel's handler: record the sender, never forward and never die.
sub note {
  my ($name, $info) = @_;
  # Same rule as on_signal: this runs between the read and the `$!` test that
  # classifies it, and the record it builds allocates. Losing EINTR there ends
  # the sentinel before it answers, which turns a group send into no answer.
  my ($saved_status, $saved_errno) = ($?, $!);
  my $src = $info // {};
  my $signo = SIGTERM;
  for my $num (keys %SIG_NAMES) { $signo = $num if $SIG_NAMES{$num} eq $name; }
  push @seen, join(' ', map { defined $_ ? $_ : 0 } ($signo, $src->{pid}, $src->{uid}, $src->{code}));
  ($?, $!) = ($saved_status, $saved_errno);
}

# Forked AFTER the command, so it is the newest member of
# the process group -- xnu's pgrp_iterate signals it before the command
# (LIST_INSERT_HEAD) -- and it never forks, so no child of its own can write
# its siginfo slot. It answers one query per 'q' and exits on EOF. It holds
# none of the phase's stdio (all three are reopened on /dev/null, or the gate's
# reader would wait for its EOF). Returns (0, undef, undef) on any failure; the
# child side never returns.
sub start_sentinel {
  my ($handlers) = @_;
  my ($qr, $qw, $ar, $aw);
  pipe($qr, $qw) or return (0, undef, undef);
  if (!pipe($ar, $aw)) { close($qr); close($qw); return (0, undef, undef); }
  # Until its own sigaction runs the sentinel still carries the witness's
  # handlers, and a TERM in that window would run on_signal there: it would
  # forward to the command and write a "direct" line. The caller already holds
  # the installed signals (hold_signals, above); the child installs note()
  # BEFORE unblocking, and the parent keeps holding -- unblocking here would
  # reopen the window in the middle of the witness's own setup.
  my $held = POSIX::SigSet->new;
  $held->addset($_) for keys %$handlers;
  my $block = keys %$handlers;
  hold_signals();
  my $pid = fork();
  if (!defined $pid) {
    close($qr); close($qw); close($ar); close($aw);
    return (0, undef, undef);
  }
  if ($pid == 0) {
    close($qw);
    close($ar);
    $SIG{PIPE} = 'IGNORE';   # the witness may be gone; a failed answer is not fatal
    open(STDIN, '<', '/dev/null') and open(STDOUT, '>', '/dev/null') and open(STDERR, '>', '/dev/null')
      or POSIX::_exit(1);
    for my $signo (keys %$handlers) {
      my $action = POSIX::SigAction->new(\&note, POSIX::SigSet->new, SA_SIGINFO);
      POSIX::sigaction($signo, $action) or POSIX::_exit(1);
    }
    POSIX::sigprocmask(SIG_UNBLOCK, $held) if $block;   # only now can a held signal run note()
    while (1) {
      $! = 0;   # a stale EINTR must not turn an EOF into a retry
      my $got = sysread($qr, my $byte, 1);
      next if !defined $got && $! == EINTR;
      POSIX::_exit(0) if !defined $got || $got == 0;   # EOF: the witness is done
      next unless $byte eq 'q';
      for my $entry (@seen) { syswrite($aw, "S $entry\n"); }
      syswrite($aw, "E\n");
      @seen = ();
    }
  }
  close($qr);
  close($aw);
  return ($pid, $qw, $ar);
}

# One query: 'q', then the sentinel's answer lines up to "E". Returns a list of
# {signo, pid, uid, code} -- () when there is no sentinel, or it is gone.
sub ask_sentinel {
  return () if $sentinel_pid <= 0 || !defined $q_w || !defined $a_r;
  return () if !defined syswrite($q_w, 'q');
  my @answers;
  while (1) {
    $! = 0;   # a stale EINTR must not turn an EOF into a retry
    free_signals();   # the answer wait is a window: deliver here, not in the parse
    my $line = <$a_r>;
    hold_signals();
    if (!defined $line) {
      last if $! == 0;      # EOF: the sentinel is gone (no errno was set)
      next if $! == EINTR;  # interrupted by a caught signal: ask again
      last;                 # EPIPE/EBADF: the sentinel is gone
    }
    chomp $line;
    last if $line eq 'E';
    next unless $line =~ /^S (\d+) (\d+) (\d+) (-?\d+)$/;
    push @answers, { signo => $1 + 0, pid => $2 + 0, uid => $3 + 0, code => $4 + 0 };
  }
  return @answers;
}

# One "group" line per sentinel entry, and one held own copy retired per
# entry: an entry is the sentinel's copy of a send the witness caught too, so
# the two are one event and not two. An entry that retires a held
# copy is spent; one that does not stays claimable in %answered, because the
# witness's own copy can be delivered long after the query that reported it.
sub record_group_answers {
  for my $entry (ask_sentinel()) {
    write_signal_line($entry, 'group', 0);
    my $retired = 0;
    for my $i (0 .. $#held) {
      next unless $held[$i]{signo} == $entry->{signo};
      splice(@held, $i, 1);
      $retired = 1;
      last;
    }
    $answered{$entry->{signo}}++ unless $retired;
  }
}

sub record_signal {
  my ($info) = @_;
  # Forward first, so the ps work never delays the child's own handling.
  kill($info->{signo}, $child_pid) if $child_pid > 0 && !$child_reaped;
  # The sentinel is childless, so every entry it holds is a sender.
  record_group_answers();
  # An entry the sentinel reported and no held copy retired is this copy's:
  # one send, and it is on the record already.
  if (($answered{$info->{signo}} // 0) > 0) { $answered{$info->{signo}}--; return; }
  # Unaccounted for -- unless a sentinel is still coming. This runs between the
  # command fork and start_sentinel, and a group send landing in that window is
  # posted to the sentinel as well (it is the newest member), so its spell in
  # the witness's own slot proves nothing yet. Hold it: the post-waitpid query
  # is the one always answered after the sentinel's handler has run. With no
  # sentinel at all there is nothing to wait for, and the gate's own hang guard
  # signals this pid directly.
  if (!$sentinel_done) { push @held, $info; return; }
  write_signal_line($info, 'direct', 1);
}

# Exit-path helpers. A copy is queued by on_signal when $busy is set; draining
# runs record_signal on it (which asks the sentinel, and retires a held copy the
# answer claims). Only a copy no sentinel entry claims is the witness's own
# catch, and it is written at most once.
sub drain_queued {
  while (my $next = shift @queue) { record_signal($next); }
}

sub flush_held {
  while (@held) {
    for my $copy (splice(@held)) {
      if (($answered{$copy->{signo}} // 0) > 0) { $answered{$copy->{signo}}--; next; }
      write_signal_line($copy, 'direct', 1);
    }
  }
}

sub resolve_late_signals {
  while (@queue || @held) { drain_queued(); flush_held(); }
}

sub on_signal {
  my ($name, $info) = @_;
  # A handler runs at an opcode boundary of whatever the witness was doing --
  # commonly between waitpid() and the `$status = $?` that records the child's
  # status, or between a read and the `$!` test that reads it. ps_line and
  # write_ps_snapshot fork, and a fork sets both $? and $!, so hand the
  # interrupted code its own values back. Without this the witness can report
  # the ps child's status instead of the phase's -- exit 0 for a phase that was
  # killed, or 126 when a handled signal's EINTR is no longer visible in $!.
  # That is instrumentation changing the phase's verdict, which is forbidden.
  my ($saved_status, $saved_errno) = ($?, $!);
  # Hand back the mask that was in effect at entry, not "unblock": this runs at
  # the boundary of a wait window (unblocked) as often as not, and the query
  # below re-blocks the set on its way out. Restoring nothing would leave the
  # witness with TERM blocked in the middle of a window it meant to keep open.
  my $saved_mask = POSIX::SigSet->new;
  POSIX::sigprocmask(SIG_BLOCK, POSIX::SigSet->new, $saved_mask);
  my $signo = SIGTERM;
  for my $num (keys %SIG_NAMES) { $signo = $num if $SIG_NAMES{$num} eq $name; }
  my %entry = (signo => $signo, pid => $info->{pid}, uid => $info->{uid}, code => $info->{code});
  if ($child_pid <= 0) {
    push @pending, \%entry;
  } else {
    push @queue, \%entry;
    if (!$busy) {
      $busy = 1;
      while (my $next = shift @queue) { record_signal($next); }
      $busy = 0;
    }
  }
  POSIX::sigprocmask(SIG_SETMASK, $saved_mask);
  ($?, $!) = ($saved_status, $saved_errno);
  return;
}

# Install the handlers BEFORE forking. A signal the witness inherited as
# ignored (a non-interactive bash `&` job ignores INT) stays ignored, so the
# child's inherited dispositions are exactly what they were without the witness.
my %installed;
for my $signo (SIGTERM, SIGINT, SIGHUP) {
  my $old = POSIX::SigAction->new;
  POSIX::sigaction($signo, undef, $old);
  next if defined $old->{HANDLER} && $old->{HANDLER} eq 'IGNORE';
  my $action = POSIX::SigAction->new(\&on_signal, POSIX::SigSet->new, SA_SIGINFO);
  POSIX::sigaction($signo, $action) or print STDERR "signal-witness: sigaction($signo) failed: $!\n";
  $installed{$signo} = 1;
}

# The phase's own mask, read before the witness blocks anything, so the command
# child can be handed back exactly the disposition the phase gave it. Read with
# an empty set: this changes nothing, it only reports the current mask.
$orig_mask = POSIX::SigSet->new;
POSIX::sigprocmask(SIG_BLOCK, POSIX::SigSet->new, $orig_mask);
$hold_set = POSIX::SigSet->new;
$hold_set->addset($_) for keys %installed;
hold_signals();

# Exec barrier: the write end is close-on-exec, so the parent's read on the read
# end returns EOF exactly when the command has exec'd (or died) -- the event that
# re-inserts the command at the head of the pgrp list (kern_proc.c:2608). Perl
# already sets FD_CLOEXEC on every fd above $^F (=2), so this is belt and
# braces for the fds pipe() just handed us.
my ($exec_r, $exec_w);
if (!pipe($exec_r, $exec_w)) {
  undef $exec_r;
  undef $exec_w;
  print STDERR "signal-witness: exec barrier pipe failed: $!\n";
} elsif (!fcntl($exec_w, F_SETFD, FD_CLOEXEC)) {
  print STDERR "signal-witness: exec barrier FD_CLOEXEC failed: $!\n";
}

my $pid = fork();
if (!defined $pid) {
  print STDERR "signal-witness: fork failed: $!\n";
  append_record('{"event":"exit","at":' . json_string(iso_now()) . ',"childPid":null,"exitCode":null,"termSignal":null,"sentinelPid":null}');
  exit 126;
}
if ($pid == 0) {
  for my $signo (keys %installed) { POSIX::sigaction($signo, POSIX::SigAction->new('DEFAULT')); }
  # The witness holds the set; the phase did not. Hand the command the mask the
  # phase would have given it, so a phase that blocks TERM on its own children
  # still does -- and one that does not is not silently blocked by us.
  POSIX::sigprocmask(SIG_SETMASK, $orig_mask);
  # Exec barrier, child side: drop the read end and let the close-on-exec write
  # end vanish at exec -- that close is the parent's EOF. Only a failed exec
  # writes here, so the parent can tell "exec'd" from "could not exec".
  close($exec_r) if defined $exec_r;
  { exec { $command[0] } @command; }
  print STDERR "signal-witness: exec $command[0] failed: $!\n";
  syswrite($exec_w, "$!") if defined $exec_w;
  POSIX::_exit(127);
}
$child_pid = $pid;
while (my $early = shift @pending) { on_signal($SIG_NAMES{$early->{signo}}, $early); }
# Exec barrier, parent side: block until the command's exec closed the write end.
# Free the set around this wait like every other blocking wait, so a signal
# posted in this window is caught and queued rather than held (and dropped).
my $exec_errno = '';
if (defined $exec_r) {
  close($exec_w) if defined $exec_w;
  $busy = 1;
  free_signals();
  while (1) {
    my $n = sysread($exec_r, my $buf, 256);
    if (!defined $n) { next if $! == EINTR; last; }
    last if $n == 0;
    $exec_errno .= $buf;
  }
  free_signals();
  $busy = 0;
  close($exec_r);
  undef $exec_r;
}
print STDERR "signal-witness: command exec failed: $exec_errno\n" if $exec_errno ne '';
# Started after the command's EXEC, so the command keeps its inherited SIGPIPE
# disposition and the sentinel is the newest member of the group (see the
# exec-order note in the header).
my ($sentinel_pid_started, $sentinel_q, $sentinel_a) = start_sentinel(\%installed);
$sentinel_pid = $sentinel_pid_started;
$q_w = $sentinel_q;
$a_r = $sentinel_a;
# Last: until this is set, a signal caught in the window above is held rather
# than written as the witness's own, and resolved by the post-waitpid query.
$sentinel_done = 1;
$SIG{PIPE} = 'IGNORE';   # a query or answer write to a gone sentinel is not fatal

my $status;
while (1) {
  # The phase's own lifetime wait: the one window a signal to the witness is
  # meant to interrupt, and the only place the handler can run while the phase
  # is alive.
  free_signals();
  my $got = waitpid($child_pid, 0);
  hold_signals();
  if ($got == $child_pid) { $status = $?; $child_reaped = 1; last; }
  next if $got == -1 && $! == EINTR;
  last;   # ECHILD or anything else: status unknown
}

my ($exit_code, $term_signal, $witness_exit);
if (!defined $status) {
  $witness_exit = 126;
} elsif ($status & 127) {
  my $signo = $status & 127;
  my @names = split(' ', $Config{sig_name} // '');
  $term_signal = $SIG_NAMES{$signo} // (defined $names[$signo] ? $names[$signo] : "$signo");
  $witness_exit = 128 + $signo;
} else {
  $exit_code = $status >> 8;
  $witness_exit = $exit_code;
}
# FREE from here to exit, deliberately. A group send is posted to the sentinel
# first and to this pid LAST (probed: the newer member's handler ran first, and
# the post to this pid, which the killer reaches last, returned well after the
# command was signalled -- the same span this exit path takes). A post that finds
# the set held stays PENDING and process exit drops it (probed: POSIX::sigpending
# reports it and the process exits with it still pending): a replica of that
# sequence that held the set across this point recorded no signal line at all,
# and every run with the same replica unblocked here. Unblocking first delivers
# that copy into on_signal, which queues it ($busy), so the loop below writes it
# instead of losing it.
#
# It is also what makes the query below readable as final: this pid is posted
# after the sentinel, the query is a blocking read, and the sentinel cannot
# answer before it has been scheduled -- at which point its own handler has run
# ("ordered").
#
# This runs on the main path, not in a handler. $busy keeps a delivery during
# it to a queue push, so record_signal is never re-entered and two ask_sentinel
# queries never interleave on the same pipes; this loop owns the ordering: ask,
# resolve what the answer claimed, then write only what nothing claimed.
$busy = 1;
free_signals();
# The query, asked UNCONDITIONALLY: a group send can reach the sentinel and
# never reach this pid at all (the killer's loop skips a zombie), so "no copy
# of my own" is not "no send". It is also the query that names the sender when
# the copy that was delivered is a direct one.
record_group_answers();
resolve_late_signals();
# ask_sentinel() re-blocks the set on the way out of each read, so free it again
# before the reap: the reap is a blocking wait inside the exit window, and a post
# delivered there is queued by the resolve below instead of dropped at exit.
free_signals();
# The sentinel exits on this EOF. Reap it BEFORE the exit line, so a recorded
# sentinelPid is never a zombie the reader could still signal.
close($q_w) if defined $q_w;
$q_w = undef;
if ($sentinel_pid > 0) {
  while (1) {
    my $got = waitpid($sentinel_pid, 0);
    last if $got == $sentinel_pid;
    next if $got == -1 && $! == EINTR;
    last;
  }
}
# A copy delivered during the reap: with the pipe closed ask_sentinel() reports
# nothing (it never touches the mask), so it degrades to its own "direct" line
# rather than waiting on a sentinel that is gone.
resolve_late_signals();
free_signals();
$busy = 0;
append_record('{"event":"exit","at":' . json_string(iso_now())
  . ',"childPid":' . json_number($child_pid)
  . ',"exitCode":' . json_number($exit_code)
  . ',"termSignal":' . json_string($term_signal)
  . ',"sentinelPid":' . json_number($sentinel_pid > 0 ? $sentinel_pid : undef) . '}');
exit $witness_exit;
