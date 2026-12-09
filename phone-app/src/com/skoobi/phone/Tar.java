package com.skoobi.phone;

import android.system.ErrnoException;
import android.system.Os;
import android.system.OsConstants;
import android.system.StructStat;

import java.io.BufferedInputStream;
import java.io.EOFException;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.zip.GZIPInputStream;

/**
 * Unpacks a .tar.gz (the Ubuntu Base root file system) with what an app has:
 * no tar program, and no hard links, which Android forbids in app folders.
 * Hard links become copies, as proot's --link2symlink would make them look the
 * same anyway. Owners are not kept: everything belongs to the app. Each file
 * keeps its permission bits, plus read and write for the owner.
 *
 * Understands ustar, GNU long names and pax headers; skips device files.
 */
final class Tar {
    private static final int BLOCK = 512;

    private Tar() {
    }

    static void extractGz(InputStream raw, File dest) throws IOException {
        InputStream in = new BufferedInputStream(
            new GZIPInputStream(new BufferedInputStream(raw, 1 << 16), 1 << 16), 1 << 16);
        mkdirs(dest);
        byte[] header = new byte[BLOCK];
        byte[] buf = new byte[1 << 16];
        Map<String, String> pax = null;
        String longName = null;
        String longLink = null;
        List<File> dirs = new ArrayList<>();
        List<Integer> dirModes = new ArrayList<>();
        int zeroBlocks = 0;
        while (true) {
            if (!readBlock(in, header)) {
                break; // no end marker; the archive was checked by its hash
            }
            if (isZero(header)) {
                if (++zeroBlocks == 2) {
                    break;
                }
                continue;
            }
            zeroBlocks = 0;

            String name = text(header, 0, 100);
            int mode = (int) number(header, 100, 8);
            long size = number(header, 124, 12);
            char type = (char) header[156];
            String link = text(header, 157, 100);
            if (text(header, 257, 6).startsWith("ustar")) {
                String prefix = text(header, 345, 155);
                if (!prefix.isEmpty()) {
                    name = prefix + "/" + name;
                }
            }

            if (type == 'x' || type == 'g' || type == 'L' || type == 'K') {
                byte[] data = readData(in, size);
                if (type == 'x') {
                    pax = parsePax(data);
                } else if (type == 'L') {
                    longName = cString(data);
                } else if (type == 'K') {
                    longLink = cString(data);
                }
                continue;
            }
            if (pax != null) {
                if (pax.containsKey("path")) {
                    name = pax.get("path");
                }
                if (pax.containsKey("linkpath")) {
                    link = pax.get("linkpath");
                }
                if (pax.containsKey("size")) {
                    size = Long.parseLong(pax.get("size"));
                }
            }
            if (longName != null) {
                name = longName;
            }
            if (longLink != null) {
                link = longLink;
            }
            pax = null;
            longName = null;
            longLink = null;

            String rel = safePath(name);
            if (rel == null) {
                throw new IOException("unsafe path in archive: " + name);
            }
            File target = rel.isEmpty() ? dest : new File(dest, rel);
            switch (type) {
                case '5':
                    mkdirs(target);
                    dirs.add(target);
                    dirModes.add(mode);
                    skip(in, size + padding(size));
                    break;
                case '2':
                    clear(target);
                    try {
                        Os.symlink(link, target.getPath());
                    } catch (ErrnoException e) {
                        throw new IOException("symlink " + target + ": " + e.getMessage());
                    }
                    skip(in, size + padding(size));
                    break;
                case '1': {
                    String from = safePath(link);
                    if (from == null || from.isEmpty()) {
                        throw new IOException("unsafe hard link in archive: " + link);
                    }
                    clear(target);
                    copyFile(new File(dest, from), target);
                    chmod(target, fileMode(mode));
                    skip(in, size + padding(size));
                    break;
                }
                case '0':
                case '\0':
                case '7':
                    clear(target);
                    try (OutputStream out = new FileOutputStream(target)) {
                        copy(in, out, size, buf);
                    }
                    skip(in, padding(size));
                    chmod(target, fileMode(mode));
                    break;
                default:
                    // character and block devices, FIFOs: proot binds /dev instead
                    skip(in, size + padding(size));
                    break;
            }
        }
        // Directories last, deepest first, so that a read-only one does not
        // block the files that go into it.
        for (int i = dirs.size() - 1; i >= 0; i--) {
            chmod(dirs.get(i), (dirModes.get(i) & 0777) | 0700);
        }
    }

    private static int fileMode(int mode) {
        return (mode & 0777) | 0600;
    }

    /** "./usr/bin/x" becomes "usr/bin/x"; anything with ".." is refused (null). */
    static String safePath(String name) {
        StringBuilder out = new StringBuilder();
        for (String part : name.split("/")) {
            if (part.isEmpty() || part.equals(".")) {
                continue;
            }
            if (part.equals("..")) {
                return null;
            }
            if (out.length() > 0) {
                out.append('/');
            }
            out.append(part);
        }
        return out.toString();
    }

    /** Makes room for a new entry: its parent exists and nothing is in its place. */
    private static void clear(File target) throws IOException {
        File parent = target.getParentFile();
        if (parent != null) {
            mkdirs(parent);
        }
        StructStat st;
        try {
            st = Os.lstat(target.getPath());
        } catch (ErrnoException e) {
            if (e.errno == OsConstants.ENOENT) {
                return;
            }
            throw new IOException("lstat " + target + ": " + e.getMessage());
        }
        if (OsConstants.S_ISDIR(st.st_mode)) {
            throw new IOException("a directory is in the way: " + target);
        }
        if (!target.delete()) {
            throw new IOException("cannot replace " + target);
        }
    }

    private static void mkdirs(File dir) throws IOException {
        if (!dir.isDirectory() && !dir.mkdirs()) {
            throw new IOException("cannot create " + dir);
        }
    }

    private static void chmod(File f, int mode) throws IOException {
        try {
            Os.chmod(f.getPath(), mode);
        } catch (ErrnoException e) {
            throw new IOException("chmod " + f + ": " + e.getMessage());
        }
    }

    private static void copyFile(File from, File to) throws IOException {
        byte[] buf = new byte[1 << 16];
        try (InputStream in = new FileInputStream(from); OutputStream out = new FileOutputStream(to)) {
            int n;
            while ((n = in.read(buf)) > 0) {
                out.write(buf, 0, n);
            }
        }
    }

    private static long padding(long size) {
        return (BLOCK - size % BLOCK) % BLOCK;
    }

    private static boolean readBlock(InputStream in, byte[] block) throws IOException {
        int off = 0;
        while (off < block.length) {
            int n = in.read(block, off, block.length - off);
            if (n < 0) {
                if (off == 0) {
                    return false;
                }
                throw new EOFException("archive ends inside a header");
            }
            off += n;
        }
        return true;
    }

    private static byte[] readData(InputStream in, long size) throws IOException {
        if (size < 0 || size > (1 << 20)) {
            throw new IOException("header data too large: " + size);
        }
        byte[] data = new byte[(int) size];
        int off = 0;
        while (off < data.length) {
            int n = in.read(data, off, data.length - off);
            if (n < 0) {
                throw new EOFException("archive ends inside header data");
            }
            off += n;
        }
        skip(in, padding(size));
        return data;
    }

    private static void copy(InputStream in, OutputStream out, long size, byte[] buf)
            throws IOException {
        long left = size;
        while (left > 0) {
            int n = in.read(buf, 0, (int) Math.min(buf.length, left));
            if (n < 0) {
                throw new EOFException("archive ends inside a file");
            }
            out.write(buf, 0, n);
            left -= n;
        }
    }

    private static void skip(InputStream in, long n) throws IOException {
        while (n > 0) {
            long skipped = in.skip(n);
            if (skipped <= 0) {
                if (in.read() < 0) {
                    throw new EOFException("archive ends early");
                }
                skipped = 1;
            }
            n -= skipped;
        }
    }

    private static boolean isZero(byte[] block) {
        for (byte b : block) {
            if (b != 0) {
                return false;
            }
        }
        return true;
    }

    private static String text(byte[] b, int off, int len) {
        int end = off;
        while (end < off + len && b[end] != 0) {
            end++;
        }
        return new String(b, off, end - off, StandardCharsets.UTF_8);
    }

    private static String cString(byte[] b) {
        return text(b, 0, b.length);
    }

    /** Octal, or base-256 when the high bit of the first byte is set. */
    private static long number(byte[] b, int off, int len) {
        if ((b[off] & 0x80) != 0) {
            long v = b[off] & 0x7f;
            for (int i = off + 1; i < off + len; i++) {
                v = (v << 8) | (b[i] & 0xff);
            }
            return v;
        }
        long v = 0;
        for (int i = off; i < off + len; i++) {
            byte c = b[i];
            if (c >= '0' && c <= '7') {
                v = v * 8 + (c - '0');
            } else if (c == 0 || c == ' ') {
                if (v != 0) {
                    break;
                }
            }
        }
        return v;
    }

    /** Pax records: "<length> <key>=<value>\n". */
    private static Map<String, String> parsePax(byte[] data) throws IOException {
        Map<String, String> out = new HashMap<>();
        int pos = 0;
        while (pos < data.length) {
            int space = pos;
            while (space < data.length && data[space] != ' ') {
                space++;
            }
            if (space >= data.length) {
                break;
            }
            int len;
            try {
                len = Integer.parseInt(new String(data, pos, space - pos, StandardCharsets.US_ASCII));
            } catch (NumberFormatException e) {
                throw new IOException("bad pax header");
            }
            if (len <= 0 || pos + len > data.length) {
                throw new IOException("bad pax record length");
            }
            String record = new String(data, space + 1, pos + len - space - 1, StandardCharsets.UTF_8);
            if (record.endsWith("\n")) {
                record = record.substring(0, record.length() - 1);
            }
            int eq = record.indexOf('=');
            if (eq > 0) {
                out.put(record.substring(0, eq), record.substring(eq + 1));
            }
            pos += len;
        }
        return out;
    }
}
