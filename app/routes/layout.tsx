import { Outlet } from "react-router";

export default function Layout() {
  return (
    <div className="flex-1 flex flex-col max-w-3xl w-full mx-auto px-3 py-6 sm:px-6 sm:py-12 lg:py-20">
      <Outlet />
    </div>
  );
}
