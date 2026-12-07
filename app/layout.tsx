import "leaflet/dist/leaflet.css";
import "./globals.css";

export const metadata = { title: "HAB ops · fleet" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
