import "./style.css";
export const metadata = {
  title: "Harbor — Private storage",
  description: "Your personal file workspace",
};
export default function Root({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
