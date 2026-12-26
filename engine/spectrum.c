/* Spectrum tap and phrase loop for the web UI (JACK client "spectrum").
 *
 * Ports:  in  mic     input of the processing chain (after the Input trim)
 *         in  out     what is sent to the radio (after the Output trim)
 *         in  rec     card input, recorded as the test phrase
 *         out loop    the recorded phrase, repeated (replaces the microphone
 *                     while the UI has the loop on)
 *
 * The JACK callback only copies samples, so it can never hold up the TX audio;
 * the FFTs run in the main thread at low priority, and only while the web
 * backend is connected. Protocol (TCP, one client at a time is enough, up to 4):
 *   spectrum -> web   one JSON object per line, ~11 per second
 *   web -> spectrum   "rec <seconds>" | "stop" | "loop 1" | "loop 0"
 *
 * Usage: ct2iep-spectrum [port] [phrase.wav]
 */
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <fftw3.h>
#include <jack/jack.h>
#include <jack/ringbuffer.h>
#include <math.h>
#include <poll.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <unistd.h>

#define NFFT 8192               /* 5.9 Hz per bin at 48 kHz */
#define HOP 4096
#define MAX_REC_S 30
#define GAP_S 0.4               /* pause between repetitions */
#define FMIN 50.0
#define FMAX 8000.0
#define BANDS 44                /* 6 per octave, 50 Hz - 8 kHz */
#define MAX_CLIENTS 4

static jack_client_t *jc;
static jack_port_t *p_mic, *p_out, *p_rec, *p_loop;
static jack_ringbuffer_t *rb_mic, *rb_out;
static float *phrase;                       /* recorded phrase */
static size_t rec_max;
static double rate;
static volatile sig_atomic_t quit = 0;

/* shared with the JACK thread */
static atomic_int analysing;                /* copy audio to the ring buffers */
static atomic_int recording;                /* 1 = record, back to 0 when full */
static atomic_int looping;
static atomic_size_t rec_target, rec_pos, phrase_len, loop_pos;

static int process(jack_nframes_t n, void *arg)
{
    (void)arg;
    const size_t bytes = n * sizeof(float);
    if (atomic_load(&analysing) && jack_ringbuffer_write_space(rb_mic) >= bytes
        && jack_ringbuffer_write_space(rb_out) >= bytes) {
        jack_ringbuffer_write(rb_mic, jack_port_get_buffer(p_mic, n), bytes);
        jack_ringbuffer_write(rb_out, jack_port_get_buffer(p_out, n), bytes);
    }
    if (atomic_load(&recording)) {
        const float *in = jack_port_get_buffer(p_rec, n);
        size_t pos = atomic_load(&rec_pos), end = atomic_load(&rec_target);
        size_t k = end > pos ? end - pos : 0;
        if (k > n) k = n;
        memcpy(phrase + pos, in, k * sizeof(float));
        atomic_store(&rec_pos, pos + k);
        if (pos + k >= end) atomic_store(&recording, 0);
    }
    float *out = jack_port_get_buffer(p_loop, n);
    size_t len = atomic_load(&phrase_len);
    if (atomic_load(&looping) && len) {
        const size_t total = len + (size_t)(GAP_S * rate), fade = (size_t)(0.01 * rate);
        size_t pos = atomic_load(&loop_pos);
        for (jack_nframes_t i = 0; i < n; i++) {
            float v = 0;
            if (pos < len) {
                v = phrase[pos];
                if (pos < fade) v *= (float)pos / fade;
                else if (len - pos < fade) v *= (float)(len - pos) / fade;
            }
            out[i] = v;
            if (++pos >= total) pos = 0;
        }
        atomic_store(&loop_pos, pos);
    } else {
        memset(out, 0, bytes);
    }
    return 0;
}

static void on_signal(int s) { (void)s; quit = 1; }
static void on_shutdown(void *arg) { (void)arg; quit = 1; }

/* ---- phrase file: WAV, mono, 32-bit float ---- */
static void put32(unsigned char *b, unsigned v) { b[0] = v; b[1] = v >> 8; b[2] = v >> 16; b[3] = v >> 24; }
static unsigned get32(const unsigned char *b) { return b[0] | b[1] << 8 | b[2] << 16 | (unsigned)b[3] << 24; }

static void save_wav(const char *path, size_t len)
{
    unsigned char h[44] = "RIFF____WAVEfmt ";
    const unsigned bytes = len * 4, r = (unsigned)rate;
    put32(h + 4, 36 + bytes); put32(h + 16, 16);
    h[20] = 3; h[22] = 1;                              /* IEEE float, 1 channel */
    put32(h + 24, r); put32(h + 28, r * 4);
    h[32] = 4; h[34] = 32;
    memcpy(h + 36, "data", 4); put32(h + 40, bytes);
    char tmp[512];
    snprintf(tmp, sizeof tmp, "%s.tmp", path);
    FILE *f = fopen(tmp, "wb");
    if (!f) { fprintf(stderr, "[spectrum] %s: %s\n", tmp, strerror(errno)); return; }
    int ok = fwrite(h, 1, 44, f) == 44 && fwrite(phrase, 4, len, f) == len;
    ok = fclose(f) == 0 && ok;
    if (!ok || rename(tmp, path)) fprintf(stderr, "[spectrum] could not save %s\n", path);
}

static size_t load_wav(const char *path)               /* only files written above */
{
    unsigned char h[44];
    FILE *f = fopen(path, "rb");
    if (!f) return 0;
    size_t len = 0;
    if (fread(h, 1, 44, f) == 44 && !memcmp(h, "RIFF", 4) && !memcmp(h + 36, "data", 4)
        && h[20] == 3 && h[22] == 1 && h[34] == 32 && get32(h + 24) == (unsigned)rate) {
        len = get32(h + 40) / 4;
        if (len > rec_max) len = rec_max;
        len = fread(phrase, 4, len, f);
        for (size_t i = 0; i < len; i++) if (!isfinite(phrase[i])) phrase[i] = 0;
    }
    fclose(f);
    return len;
}

/* ---- analysis ---- */
static float hist[2][NFFT], win[NFFT], *fin;
static fftwf_complex *fout;
static fftwf_plan plan;
static double win_pow;

/* band levels in dBFS (a full-scale sine reads 0 dB) */
static double analyse(const float *x, double *db)
{
    for (int i = 0; i < NFFT; i++) fin[i] = x[i] * win[i];
    fftwf_execute(plan);
    const double df = rate / NFFT, half = pow(2, 1.0 / 12), k = 4.0 / (NFFT * win_pow);
    double sum = 0;
    for (int b = 0; b < BANDS; b++) {
        const double fc = FMIN * pow(FMAX / FMIN, b / (BANDS - 1.0));
        const double lo = fc / half / df, hi = fc * half / df;     /* in bins */
        double p = 0;
        for (int i = (int)floor(lo + .5); i <= (int)floor(hi + .5) && i < NFFT / 2; i++) {
            const double a = fmax(lo, i - .5), z = fmin(hi, i + .5);
            if (z > a) p += (z - a) * (fout[i][0] * (double)fout[i][0] + fout[i][1] * (double)fout[i][1]);
        }
        db[b] = 10 * log10(p * k + 1e-12);
    }
    for (int i = 0; i < NFFT; i++) sum += x[i] * (double)x[i];
    return 10 * log10(2 * sum / NFFT + 1e-12);
}

static int clients[MAX_CLIENTS];
static char inbuf[MAX_CLIENTS][256];

static void command(const char *s)
{
    int secs;
    if (sscanf(s, "rec %d", &secs) == 1) {
        if (secs < 1) secs = 1;
        if (secs > MAX_REC_S) secs = MAX_REC_S;
        atomic_store(&looping, 0);
        atomic_store(&recording, 0);
        usleep(50000);                                 /* the callback has let go of the buffer */
        atomic_store(&phrase_len, 0);
        atomic_store(&rec_pos, 0);
        atomic_store(&rec_target, (size_t)(secs * rate));
        atomic_store(&recording, 1);
    } else if (!strncmp(s, "stop", 4)) {
        atomic_store(&recording, 0);
    } else if (!strncmp(s, "loop 1", 6)) {
        atomic_store(&loop_pos, 0);
        atomic_store(&looping, 1);
    } else if (!strncmp(s, "loop 0", 6)) {
        atomic_store(&looping, 0);
    }
}

static void drop(int i) { close(clients[i]); clients[i] = -1; }

int main(int argc, char **argv)
{
    const int port = argc > 1 ? atoi(argv[1]) : 5557;
    const char *path = argc > 2 ? argv[2] : "/data/engine/phrase.wav";
    signal(SIGPIPE, SIG_IGN); signal(SIGTERM, on_signal); signal(SIGINT, on_signal);

    jc = jack_client_open("spectrum", JackNoStartServer | JackUseExactName, NULL);
    if (!jc) { fprintf(stderr, "[spectrum] JACK is not available\n"); return 1; }
    rate = jack_get_sample_rate(jc);
    rec_max = (size_t)(MAX_REC_S * rate);
    phrase = calloc(rec_max, sizeof(float));
    rb_mic = jack_ringbuffer_create(1 << 18); rb_out = jack_ringbuffer_create(1 << 18);
    fin = fftwf_alloc_real(NFFT); fout = fftwf_alloc_complex(NFFT / 2 + 1);
    if (!phrase || !rb_mic || !rb_out || !fin || !fout) return 1;
    plan = fftwf_plan_dft_r2c_1d(NFFT, fin, fout, FFTW_ESTIMATE);
    for (int i = 0; i < NFFT; i++) {
        win[i] = .5 - .5 * cos(2 * M_PI * i / NFFT);
        win_pow += win[i] * win[i];
    }
    atomic_store(&phrase_len, load_wav(path));

    int ls = socket(AF_INET, SOCK_STREAM, 0), one = 1;
    setsockopt(ls, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
    struct sockaddr_in a = { .sin_family = AF_INET, .sin_port = htons(port), .sin_addr.s_addr = INADDR_ANY };
    if (bind(ls, (struct sockaddr *)&a, sizeof a) || listen(ls, 4)) { perror("[spectrum] port"); return 1; }
    fcntl(ls, F_SETFL, O_NONBLOCK);
    for (int i = 0; i < MAX_CLIENTS; i++) clients[i] = -1;

    jack_set_process_callback(jc, process, NULL);
    jack_on_shutdown(jc, on_shutdown, NULL);
    p_mic = jack_port_register(jc, "mic", JACK_DEFAULT_AUDIO_TYPE, JackPortIsInput, 0);
    p_out = jack_port_register(jc, "out", JACK_DEFAULT_AUDIO_TYPE, JackPortIsInput, 0);
    p_rec = jack_port_register(jc, "rec", JACK_DEFAULT_AUDIO_TYPE, JackPortIsInput, 0);
    p_loop = jack_port_register(jc, "loop", JACK_DEFAULT_AUDIO_TYPE, JackPortIsOutput, 0);
    if (!p_mic || !p_out || !p_rec || !p_loop || jack_activate(jc)) return 1;
    setpriority(PRIO_PROCESS, 0, 10);                  /* main thread only: never competes with the audio */
    fprintf(stderr, "[spectrum] listening on %d, phrase %.1f s\n", port, atomic_load(&phrase_len) / rate);

    int fill = 0, was_rec = 0;
    static char line[4096];
    while (!quit) {
        struct pollfd fds[MAX_CLIENTS + 1];
        int nc = 0;
        fds[0] = (struct pollfd){ ls, POLLIN, 0 };
        for (int i = 0; i < MAX_CLIENTS; i++) {
            fds[i + 1] = (struct pollfd){ clients[i], POLLIN, 0 };   /* -1 is ignored */
            nc += clients[i] >= 0;
        }
        poll(fds, MAX_CLIENTS + 1, nc || was_rec ? 20 : 500);
        if (fds[0].revents & POLLIN) {
            int c = accept(ls, NULL, NULL), i = 0;
            while (i < MAX_CLIENTS && clients[i] >= 0) i++;
            if (c >= 0 && i < MAX_CLIENTS) { fcntl(c, F_SETFL, O_NONBLOCK); clients[i] = c; inbuf[i][0] = 0; }
            else if (c >= 0) close(c);
        }
        nc = 0;
        for (int i = 0; i < MAX_CLIENTS; i++) {
            if (clients[i] < 0) continue;
            if (fds[i + 1].fd == clients[i] && (fds[i + 1].revents & (POLLIN | POLLHUP | POLLERR))) {
                char *b = inbuf[i];
                size_t have = strlen(b);
                ssize_t r = recv(clients[i], b + have, sizeof inbuf[i] - 1 - have, 0);
                if (r == 0 || (r < 0 && errno != EAGAIN)) { drop(i); continue; }
                if (r > 0) b[have + r] = 0;
                for (char *nl; (nl = strchr(b, '\n')); memmove(b, nl + 1, strlen(nl + 1) + 1)) { *nl = 0; command(b); }
                if (strlen(b) > 200) b[0] = 0;
            }
            nc++;
        }
        if (!nc) atomic_store(&looping, 0);            /* nobody is watching: never leave the loop on */

        /* end of a recording */
        const int rec = atomic_load(&recording);
        if (was_rec && !rec) {
            usleep(50000);
            const size_t len = atomic_load(&rec_pos);
            atomic_store(&phrase_len, len);
            save_wav(path, len);
        }
        was_rec = rec;

        if (nc && !atomic_load(&analysing)) {          /* start with fresh audio */
            jack_ringbuffer_reset(rb_mic); jack_ringbuffer_reset(rb_out);
            memset(hist, 0, sizeof hist); fill = 0;
        }
        if (!nc && atomic_load(&analysing)) { atomic_store(&analysing, 0); usleep(50000); }
        else if (nc) atomic_store(&analysing, 1);
        if (!nc) continue;

        while (jack_ringbuffer_read_space(rb_out) >= HOP * sizeof(float)
               && jack_ringbuffer_read_space(rb_mic) >= HOP * sizeof(float)) {
            jack_ringbuffer_t *rb[2] = { rb_mic, rb_out };
            for (int c = 0; c < 2; c++) {
                memmove(hist[c], hist[c] + HOP, (NFFT - HOP) * sizeof(float));
                jack_ringbuffer_read(rb[c], (char *)(hist[c] + NFFT - HOP), HOP * sizeof(float));
            }
            if (fill < NFFT / HOP) fill++;
            if (fill < NFFT / HOP || jack_ringbuffer_read_space(rb_out) >= 4 * HOP * sizeof(float)) continue;
            double db[2][BANDS], lv[2];
            for (int c = 0; c < 2; c++) lv[c] = analyse(hist[c], db[c]);
            int n = snprintf(line, sizeof line, "{\"mic_db\":%.1f,\"out_db\":%.1f,\"rec\":%.1f,\"len\":%.1f,\"loop\":%d,\"pos\":%.2f",
                             lv[0], lv[1], rec ? atomic_load(&rec_pos) / rate : -1.0, atomic_load(&phrase_len) / rate,
                             atomic_load(&looping), atomic_load(&loop_pos) / rate);
            for (int c = 0; c < 2; c++) {
                n += snprintf(line + n, sizeof line - n, ",\"%s\":[", c ? "out" : "mic");
                for (int b = 0; b < BANDS; b++) n += snprintf(line + n, sizeof line - n, b ? ",%.1f" : "%.1f", db[c][b]);
                n += snprintf(line + n, sizeof line - n, "]");
            }
            n += snprintf(line + n, sizeof line - n, "}\n");
            for (int i = 0; i < MAX_CLIENTS; i++)
                if (clients[i] >= 0 && send(clients[i], line, n, MSG_NOSIGNAL) != n) drop(i);   /* slow or gone */
        }
    }
    atomic_store(&looping, 0);
    jack_client_close(jc);
    return 0;
}
